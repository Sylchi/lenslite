import { createSignal } from "solid-js";
import { createMutable } from "solid-js/store";
import { uid, now, cpuMillis, memBytes, validName } from "./core";
import { nativeStorageSupported, nativeStorageStatus } from "./native";
/* ============================================================
   IndexedDB persistence
   ============================================================ */
const DB_NAME = "lenslite";
const DB_VERSION = 5;
const LEGACY_LS_KEY = "lenslite.cluster.v1";
let db = null;
function openDatabase() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
            const d = req.result;
            if (!d.objectStoreNames.contains("cluster"))
                d.createObjectStore("cluster");
            if (!d.objectStoreNames.contains("volumeFiles"))
                d.createObjectStore("volumeFiles");
            if (!d.objectStoreNames.contains("fs"))
                d.createObjectStore("fs");
            if (!d.objectStoreNames.contains("device"))
                d.createObjectStore("device");
            if (!d.objectStoreNames.contains("cas"))
                d.createObjectStore("cas");
            if (!d.objectStoreNames.contains("attachments"))
                d.createObjectStore("attachments");
            if (!d.objectStoreNames.contains("nodeEtcd"))
                d.createObjectStore("nodeEtcd");
            if (!d.objectStoreNames.contains("nodeWorker"))
                d.createObjectStore("nodeWorker");
        };
        req.onsuccess = () => {
            db = req.result;
            resolve(db);
        };
        req.onerror = () => reject(req.error);
    });
}
function idbReq(store, mode, fn) {
    return new Promise((resolve, reject) => {
        if (!db)
            return reject(new Error("IndexedDB is not open"));
        const tx = db.transaction(store, mode);
        const req = fn(tx.objectStore(store));
        tx.oncomplete = () => resolve((req && "result" in req ? req.result : undefined));
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
    });
}
export function ensureDatabaseOpen() {
    return db ? Promise.resolve(db) : openDatabase();
}
export const idbGet = (store, key) => idbReq(store, "readonly", (s) => s.get(key));
export const idbPut = (store, value, key) => idbReq(store, "readwrite", (s) => (key == null ? s.put(value) : s.put(value, key)));
export const idbDel = (store, key) => idbReq(store, "readwrite", (s) => s.delete(key));
export const idbAll = (store) => idbReq(store, "readonly", (s) => s.getAll());
export const idbClear = (store) => idbReq(store, "readwrite", (s) => s.clear());
export const DEFAULT_MESH_URL = "wss://172-245-67-49.sslip.io:8443/ws/mesh";
export function emptyWebGPUAdapter(reason = "WebGPU has not been detected yet") {
    return {
        available: false, backend: "none", reason,
        vendor: "", architecture: "", device: "", description: "",
        features: [], limits: {}, tier: "none", adapterId: "webgpu:unavailable",
    };
}
export function emptyMarketplaceState() {
    return {
        enabled: true,
        owner: "",
        nodeId: "",
        tab: {
            sessionId: "", active: false, paused: false, visibility: "visible",
            startedAt: 0, lastTickMs: 0, tabOpenMs: 0, earnedMicros: 0,
            ticks: 0, gapMissedMs: 0, lastGapMs: 0, lastHeartbeatAt: 0,
            heartbeatIntervalMs: 15000,
        },
        availability: {
            chainId: "", receipts: [], seq: 0, prev: "",
            totalCreditedMs: 0, totalEarnedMicros: 0,
            lastReceiptAt: 0, chainError: "", chainVerifiedAt: 0,
        },
        hardware: {
            profile: null, joined: false, nodeName: "", nodeId: "",
            joinedAt: 0, attestationDigest: "", buses: {},
        },
        attestation: {
            challenge: null, record: null, verified: false, verifiedAt: 0, error: "",
        },
        webgpu: {
            adapter: emptyWebGPUAdapter(), summary: null, selected: null, detectedAt: 0, error: "",
        },
        services: [],
        peerServices: [],
        websites: [],
        peerAttestations: [],
        peerAvailability: [],
        mail: { addresses: [], inbox: [], sent: [], gmail: [], error: "" },
        databases: [],
        compute: { jobs: [], lastResult: null },
        updatedAt: 0,
        error: "",
    };
}
export function emptyCrosschainState() {
    return {
        enabled: true,
        owner: "",
        nodeId: "",
        accounts: [],
        selectedChain: "bitcoin",
        paymentRequests: [],
        proposals: [],
        acceptances: [],
        fundings: [],
        claims: [],
        refunds: [],
        peerPaymentRequests: [],
        peerProposals: [],
        peerAcceptances: [],
        peerFundings: [],
        peerClaims: [],
        peerRefunds: [],
        lastPayment: null,
        updatedAt: 0,
        error: "",
    };
}
function cloneJson(value, fallback) {
    if (value === undefined || value === null)
        return fallback;
    try {
        return JSON.parse(JSON.stringify(value));
    }
    catch {
        return fallback;
    }
}
function coerceCount(value) {
    return Number.isSafeInteger(Number(value)) && Number(value) >= 0 ? Number(value) : 0;
}
export function hydrateMarketplaceState(raw) {
    const base = emptyMarketplaceState();
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return base;
    base.enabled = raw.enabled !== false;
    base.owner = typeof raw.owner === "string" ? raw.owner : "";
    base.nodeId = typeof raw.nodeId === "string" ? raw.nodeId : "";
    base.updatedAt = coerceCount(raw.updatedAt);
    base.error = typeof raw.error === "string" ? raw.error.slice(0, 240) : "";
    const tab = raw.tab && typeof raw.tab === "object" && !Array.isArray(raw.tab) ? raw.tab : {};
    base.tab = {
        ...base.tab,
        sessionId: typeof tab.sessionId === "string" ? tab.sessionId : "",
        active: false,
        paused: true,
        visibility: typeof tab.visibility === "string" ? tab.visibility : "visible",
        startedAt: coerceCount(tab.startedAt),
        lastTickMs: coerceCount(tab.lastTickMs),
        tabOpenMs: coerceCount(tab.tabOpenMs),
        earnedMicros: coerceCount(tab.earnedMicros),
        ticks: coerceCount(tab.ticks),
        gapMissedMs: coerceCount(tab.gapMissedMs),
        lastGapMs: Number.isFinite(Number(tab.lastGapMs)) ? Number(tab.lastGapMs) : 0,
        lastHeartbeatAt: coerceCount(tab.lastHeartbeatAt),
        heartbeatIntervalMs: Math.min(300000, Math.max(1000, coerceCount(tab.heartbeatIntervalMs) || 15000)),
    };
    const av = raw.availability && typeof raw.availability === "object" && !Array.isArray(raw.availability) ? raw.availability : {};
    base.availability = {
        chainId: typeof av.chainId === "string" ? av.chainId : "",
        receipts: Array.isArray(av.receipts) ? cloneJson(av.receipts.slice(-512), []) : [],
        seq: coerceCount(av.seq),
        prev: typeof av.prev === "string" ? av.prev : "",
        totalCreditedMs: coerceCount(av.totalCreditedMs),
        totalEarnedMicros: coerceCount(av.totalEarnedMicros),
        lastReceiptAt: coerceCount(av.lastReceiptAt),
        chainError: typeof av.chainError === "string" ? av.chainError.slice(0, 240) : "",
        chainVerifiedAt: coerceCount(av.chainVerifiedAt),
    };
    const hw = raw.hardware && typeof raw.hardware === "object" && !Array.isArray(raw.hardware) ? raw.hardware : {};
    base.hardware = {
        profile: hw.profile && typeof hw.profile === "object" && !Array.isArray(hw.profile) ? cloneJson(hw.profile, null) : null,
        joined: hw.joined === true,
        nodeName: typeof hw.nodeName === "string" ? hw.nodeName : "",
        nodeId: typeof hw.nodeId === "string" ? hw.nodeId : "",
        joinedAt: coerceCount(hw.joinedAt),
        attestationDigest: typeof hw.attestationDigest === "string" ? hw.attestationDigest : "",
        buses: hw.buses && typeof hw.buses === "object" && !Array.isArray(hw.buses) ? cloneJson(hw.buses, {}) : {},
    };
    const at = raw.attestation && typeof raw.attestation === "object" && !Array.isArray(raw.attestation) ? raw.attestation : {};
    base.attestation = {
        challenge: at.challenge && typeof at.challenge === "object" && !Array.isArray(at.challenge) ? cloneJson(at.challenge, null) : null,
        record: at.record && typeof at.record === "object" && !Array.isArray(at.record) ? cloneJson(at.record, null) : null,
        verified: at.verified === true,
        verifiedAt: coerceCount(at.verifiedAt),
        error: typeof at.error === "string" ? at.error.slice(0, 240) : "",
    };
    const gpu = raw.webgpu && typeof raw.webgpu === "object" && !Array.isArray(raw.webgpu) ? raw.webgpu : {};
    base.webgpu = {
        adapter: gpu.adapter && typeof gpu.adapter === "object" && !Array.isArray(gpu.adapter) ? cloneJson(gpu.adapter, emptyWebGPUAdapter()) : emptyWebGPUAdapter(),
        summary: gpu.summary && typeof gpu.summary === "object" && !Array.isArray(gpu.summary) ? cloneJson(gpu.summary, null) : null,
        selected: gpu.selected && typeof gpu.selected === "object" && !Array.isArray(gpu.selected) ? cloneJson(gpu.selected, null) : null,
        detectedAt: coerceCount(gpu.detectedAt),
        error: typeof gpu.error === "string" ? gpu.error.slice(0, 240) : "",
    };
    base.services = Array.isArray(raw.services) ? cloneJson(raw.services.slice(-64), []) : [];
    base.peerServices = Array.isArray(raw.peerServices) ? cloneJson(raw.peerServices.slice(0, 128), []) : [];
    base.websites = Array.isArray(raw.websites) ? cloneJson(raw.websites.slice(0, 32), []) : [];
    base.peerAttestations = Array.isArray(raw.peerAttestations) ? cloneJson(raw.peerAttestations.slice(0, 64), []) : [];
    base.peerAvailability = Array.isArray(raw.peerAvailability) ? cloneJson(raw.peerAvailability.slice(0, 64), []) : [];
    const mail = raw.mail && typeof raw.mail === "object" && !Array.isArray(raw.mail) ? raw.mail : {};
    base.mail = {
        addresses: Array.isArray(mail.addresses) ? mail.addresses.filter((x) => typeof x === "string").slice(0, 16) : [],
        inbox: Array.isArray(mail.inbox) ? cloneJson(mail.inbox.slice(-200), []) : [],
        sent: Array.isArray(mail.sent) ? cloneJson(mail.sent.slice(-200), []) : [],
        gmail: Array.isArray(mail.gmail) ? cloneJson(mail.gmail.slice(-200), []) : [],
        error: typeof mail.error === "string" ? mail.error.slice(0, 240) : "",
    };
    base.databases = Array.isArray(raw.databases) ? cloneJson(raw.databases.slice(0, 32), []) : [];
    const compute = raw.compute && typeof raw.compute === "object" && !Array.isArray(raw.compute) ? raw.compute : {};
    base.compute = {
        jobs: Array.isArray(compute.jobs) ? cloneJson(compute.jobs.slice(-20), []) : [],
        lastResult: compute.lastResult && typeof compute.lastResult === "object" ? cloneJson(compute.lastResult, null) : null,
    };
    return base;
}
export const S = createMutable({
    booted: false,
    booting: true,
    bootLog: [],
    mode: "browser",
    clusterSource: "local",
    realCluster: {
        url: "",
        token: "",
        autoConnect: false,
        status: "disconnected",
        context: "",
        contexts: [],
        cluster: "",
        server: "",
        version: "",
        platform: "",
        lastSyncAt: 0,
        syncCount: 0,
        error: "",
        warnings: [],
        switching: false,
    },
    meshUrl: "mesh.lenslite.local:7070",
    view: "home",
    detailId: null,
    tab: "overview",
    ns: "default",
    namespaces: ["default", "dev", "prod"],
    namespaceMeta: {},
    query: "",
    deployments: [],
    pods: [],
    services: [],
    events: [],
    access: [],
    nodes: [],
    clusterAgent: {
        ready: false,
        state: "starting",
        nodeId: "",
        nodeName: "",
        roles: [],
        clusterId: "",
        clusterName: "",
        leaderId: "",
        isLeader: false,
        term: 0,
        revision: 0,
        members: [],
        nodes: [],
        tokens: [],
        peers: [],
        workerCount: 0,
        etcd: null,
        lease: null,
        worker: null,
        config: null,
        transport: "",
        lastSnapshotAt: 0,
        error: "",
        errorCode: "",
    },
    volumes: [],
    storageClasses: [],
    host: {},
    stats: { cpu: 0, mem: 0 },
    ui: {
        eventFilter: "all",
        eventAll: false,
        terminal: { heightPct: 56, minimized: false, open: false, fontSize: 13, tab: "shell", logSource: "pod", logPod: null, dataView: "pods" },
        logPod: null,
        followLogs: true,
        check: null,
        volumeDir: "/",
        volumeFile: null,
        volumeDraft: null,
        yamlDraft: null,
        yamlTarget: null,
        yamlScope: null,
        scSelected: null,
        nsAll: true,
        activeChatId: null,
        activeContactId: null,
        activeAppId: null,
        presence: {},
        peerStatus: {},
        typing: {},
        dashboard: {
            pinned: ["chats", "contacts", "apps", "studio", "wallet", "devices"],
            widgets: { health: true, resources: true, devices: true, chats: true, apps: true, activity: true },
            appOrder: [],
            appPrefs: {},
        },
    },
    reconcile: { last: 0, busy: false, count: 0 },
    device: { id: "", name: "", pub: "", createdAt: 0, platform: "", fpUserId: "", fpTemplateId: "", fpVerifiedAt: 0 },
    devices: [],
    contacts: [],
    chats: [],
    messages: [],
    privilege: { verifiedAt: 0, method: "" },
    invites: [],
    deviceLog: [],
    signalLog: [],
    fingerprint: {
        status: "idle", error: "", readerName: "", fwVersion: "", templates: [], maxPrints: 20,
        lastIdentify: null, enrolling: false, enrollStage: 0, enrollStages: 12, sessionVerified: false, verifiedAt: 0, busy: "",
    },
    wasiImages: [],
    wasiUi: {},
    serviceAccounts: [],
    clusterRoles: [],
    roles: [],
    clusterRoleBindings: [],
    roleBindings: [],
    secrets: [],
    configMaps: [],
    validatingWebhooks: [],
    mutatingWebhooks: [],
    certificates: [],
    certificateRequests: [],
    issuers: [],
    clusterIssuers: [],
    gatewayClasses: [],
    gateways: [],
    httpRoutes: [],
    grpcRoutes: [],
    ciliumNetworkPolicies: [],
    ciliumEgressGatewayPolicies: [],
    cephClusters: [],
    cephBlockPools: [],
    cephFilesystems: [],
    fcmIngresses: [],
    gitRepositories: [],
    ociRepositories: [],
    helmRepositories: [],
    helmCharts: [],
    kustomizations: [],
    helmReleases: [],
    network: { egressRelay: "" },
    apiAudit: [],
    mesh: {
        url: DEFAULT_MESH_URL,
        autoConnect: true,
        token: "",
        status: "disconnected",
        error: "",
        nodeId: "",
        onion: "",
        serviceId: "",
        connectedAt: 0,
        lastErrorAt: 0,
        contacts: [],
        lastProbe: null,
        stats: { inbound: 0, outbound: 0 },
    },
    cas: {
        packages: [],
        installed: [],
        entitlements: [],
    },
    storageSync: {
        enabled: true,
        autoSync: true,
        lastSyncAt: 0,
        lastPeerId: "",
        lastResult: "",
        peers: {},
        tombstones: {},
        persisted: false,
    },
    wallet: {
        nodeId: "",
        address: "",
        pub: "",
        balanceMicros: 0,
        lifetimeInMicros: 0,
        lifetimeOutMicros: 0,
        config: null,
        transactions: [],
        intents: [],
        withdrawals: [],
        loaded: false,
        syncing: false,
        updatedAt: 0,
        error: "",
    },
    meshTime: {
        address: "",
        balanceMicros: 0,
        pendingSymbols: 0,
        lifetimeSymbols: 0,
        spentMicros: 0,
        sessionMs: 0,
        lifetimeOnlineMs: 0,
        claimedMs: 0,
        lastClaimAt: 0,
        claimedLastMs: 0,
        online: false,
        binding: "",
        gateway: null,
        config: null,
        rpcUrl: "https://api.devnet.solana.com",
        programId: "25rimnZMWVg8DjGKkPvZsxoPbcZ93hY81BVURhiiekmc",
        transactions: [],
        loaded: false,
        syncing: false,
        claiming: false,
        settling: false,
        updatedAt: 0,
        error: "",
    },
    telephony: {
        numbers: [],
        callLog: [],
    },
    overlay: {
        reachRecords: [],
    },
    exchange: {
        chain: [],
        peerOffers: [],
        peerProfiles: [],
        cancelledOffers: [],
        trades: [],
        tokenMeta: {},
        profile: { roles: [], capabilities: [], resources: [], name: "" },
        chainError: "",
        chainVerifiedAt: 0,
        updatedAt: 0,
        syncing: false,
    },
    marketplace: emptyMarketplaceState(),
    crosschain: emptyCrosschainState(),
});
export function serializeMarketplaceState(mp) {
    const m = mp && typeof mp === "object" ? mp : emptyMarketplaceState();
    const copy = (value) => cloneJson(value, null);
    return {
        enabled: m.enabled !== false,
        owner: typeof m.owner === "string" ? m.owner : "",
        nodeId: typeof m.nodeId === "string" ? m.nodeId : "",
        tab: { ...(m.tab || {}) },
        availability: {
            chainId: m.availability?.chainId || "",
            receipts: (m.availability?.receipts || []).slice(-512),
            seq: Number(m.availability?.seq) || 0,
            prev: m.availability?.prev || "",
            totalCreditedMs: Number(m.availability?.totalCreditedMs) || 0,
            totalEarnedMicros: Number(m.availability?.totalEarnedMicros) || 0,
            lastReceiptAt: Number(m.availability?.lastReceiptAt) || 0,
            chainError: m.availability?.chainError || "",
            chainVerifiedAt: Number(m.availability?.chainVerifiedAt) || 0,
        },
        hardware: copy(m.hardware) || {},
        attestation: copy(m.attestation) || {},
        webgpu: copy(m.webgpu) || {},
        services: copy((m.services || []).slice(-64)) || [],
        peerServices: copy((m.peerServices || []).slice(0, 128)) || [],
        websites: copy((m.websites || []).slice(0, 32)) || [],
        peerAttestations: copy((m.peerAttestations || []).slice(0, 64)) || [],
        peerAvailability: copy((m.peerAvailability || []).slice(0, 64)) || [],
        mail: {
            addresses: (m.mail?.addresses || []).slice(0, 16),
            inbox: copy((m.mail?.inbox || []).slice(-200)) || [],
            sent: copy((m.mail?.sent || []).slice(-200)) || [],
            gmail: copy((m.mail?.gmail || []).slice(-200)) || [],
            error: m.mail?.error || "",
        },
        databases: copy((m.databases || []).slice(0, 32)) || [],
        compute: copy(m.compute) || { jobs: [], lastResult: null },
        updatedAt: Number(m.updatedAt) || 0,
        error: m.error || "",
    };
}
export function serializeCrosschainState(cs) {
    const c = cs && typeof cs === "object" ? cs : emptyCrosschainState();
    const copy = (value) => cloneJson(value, []);
    return {
        enabled: c.enabled !== false,
        owner: typeof c.owner === "string" ? c.owner : "",
        nodeId: typeof c.nodeId === "string" ? c.nodeId : "",
        accounts: copy((c.accounts || []).slice(0, 32)).map((a) => ({
            chainId: String(a.chainId || ""),
            address: String(a.address || ""),
            scriptType: String(a.scriptType || ""),
            label: String(a.label || "").slice(0, 64),
            configuredAt: Number(a.configuredAt) || 0,
        })),
        selectedChain: typeof c.selectedChain === "string" ? c.selectedChain : "bitcoin",
        paymentRequests: copy((c.paymentRequests || []).slice(-64)),
        proposals: copy((c.proposals || []).slice(-64)),
        acceptances: copy((c.acceptances || []).slice(-64)),
        fundings: copy((c.fundings || []).slice(-128)),
        claims: copy((c.claims || []).slice(-128)),
        refunds: copy((c.refunds || []).slice(-128)),
        peerPaymentRequests: copy((c.peerPaymentRequests || []).slice(0, 128)),
        peerProposals: copy((c.peerProposals || []).slice(0, 128)),
        peerAcceptances: copy((c.peerAcceptances || []).slice(0, 128)),
        peerFundings: copy((c.peerFundings || []).slice(0, 256)),
        peerClaims: copy((c.peerClaims || []).slice(0, 256)),
        peerRefunds: copy((c.peerRefunds || []).slice(0, 256)),
        updatedAt: Number(c.updatedAt) || 0,
        error: typeof c.error === "string" ? c.error.slice(0, 240) : "",
    };
}
export function hydrateCrosschainState(raw) {
    const base = emptyCrosschainState();
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return base;
    const copy = (value, max) => Array.isArray(value) ? cloneJson(value.slice(0, max), []) : [];
    base.enabled = raw.enabled !== false;
    base.owner = typeof raw.owner === "string" ? raw.owner : "";
    base.nodeId = typeof raw.nodeId === "string" ? raw.nodeId : "";
    base.accounts = Array.isArray(raw.accounts) ? raw.accounts.slice(0, 32).map((a) => ({
        chainId: String(a?.chainId || ""),
        address: String(a?.address || ""),
        scriptType: String(a?.scriptType || ""),
        label: String(a?.label || "").slice(0, 64),
        configuredAt: Number(a?.configuredAt) || 0,
    })).filter((a) => a.chainId && a.address) : [];
    base.selectedChain = typeof raw.selectedChain === "string" ? raw.selectedChain : "bitcoin";
    base.paymentRequests = copy(raw.paymentRequests, 64);
    base.proposals = copy(raw.proposals, 64);
    base.acceptances = copy(raw.acceptances, 64);
    base.fundings = copy(raw.fundings, 128);
    base.claims = copy(raw.claims, 128);
    base.refunds = copy(raw.refunds, 128);
    base.peerPaymentRequests = copy(raw.peerPaymentRequests, 128);
    base.peerProposals = copy(raw.peerProposals, 128);
    base.peerAcceptances = copy(raw.peerAcceptances, 128);
    base.peerFundings = copy(raw.peerFundings, 256);
    base.peerClaims = copy(raw.peerClaims, 256);
    base.peerRefunds = copy(raw.peerRefunds, 256);
    base.updatedAt = Number(raw.updatedAt) || 0;
    base.error = typeof raw.error === "string" ? raw.error.slice(0, 240) : "";
    return base;
}
export function serialize() {
    return {
        v: 2,
        savedAt: now(),
        view: S.view,
        ns: S.ns,
        ui: {
            terminal: { ...S.ui.terminal },
            nsAll: !!S.ui.nsAll,
            dashboard: JSON.parse(JSON.stringify(S.ui.dashboard || {})),
        },
        namespaces: S.namespaces.slice(),
        namespaceMeta: JSON.parse(JSON.stringify(S.namespaceMeta || {})),
        deployments: S.deployments.map((d) => ({
            ...d,
            env: { ...(d.env || {}) },
            mounts: (d.mounts || []).map((m) => ({ ...m })),
            resources: { ...(d.resources || {}) },
        })),
        services: S.services.map((s) => ({ ...s })),
        nodes: JSON.parse(JSON.stringify(S.nodes)),
        volumes: S.volumes.map((v) => ({ ...v, accessModes: (v.accessModes || ["ReadWriteOnce"]).slice() })),
        storageClasses: S.storageClasses.map((sc) => ({ ...sc })),
        events: JSON.parse(JSON.stringify(S.events || [])),
        access: JSON.parse(JSON.stringify(S.access || [])),
        device: JSON.parse(JSON.stringify(S.device || {})),
        devices: JSON.parse(JSON.stringify(S.devices || [])),
        contacts: JSON.parse(JSON.stringify(S.contacts || [])),
        chats: JSON.parse(JSON.stringify((S.chats || []).slice(0, 200))),
        messages: JSON.parse(JSON.stringify((S.messages || []).slice(-2000))),
        invites: JSON.parse(JSON.stringify((S.invites || []).map((i) => ({ ...i, pc: undefined, dc: undefined })))),
        deviceLog: JSON.parse(JSON.stringify((S.deviceLog || []).slice(0, 120))),
        signalLog: JSON.parse(JSON.stringify((S.signalLog || []).slice(0, 120))),
        wasiImages: JSON.parse(JSON.stringify(S.wasiImages || [])),
        serviceAccounts: JSON.parse(JSON.stringify(S.serviceAccounts || [])),
        clusterRoles: JSON.parse(JSON.stringify(S.clusterRoles || [])),
        roles: JSON.parse(JSON.stringify(S.roles || [])),
        clusterRoleBindings: JSON.parse(JSON.stringify(S.clusterRoleBindings || [])),
        roleBindings: JSON.parse(JSON.stringify(S.roleBindings || [])),
        secrets: JSON.parse(JSON.stringify(S.secrets || [])),
        configMaps: JSON.parse(JSON.stringify(S.configMaps || [])),
        validatingWebhooks: JSON.parse(JSON.stringify(S.validatingWebhooks || [])),
        mutatingWebhooks: JSON.parse(JSON.stringify(S.mutatingWebhooks || [])),
        certificates: JSON.parse(JSON.stringify(S.certificates || [])),
        certificateRequests: JSON.parse(JSON.stringify(S.certificateRequests || [])),
        issuers: JSON.parse(JSON.stringify(S.issuers || [])),
        clusterIssuers: JSON.parse(JSON.stringify(S.clusterIssuers || [])),
        gatewayClasses: JSON.parse(JSON.stringify(S.gatewayClasses || [])),
        gateways: JSON.parse(JSON.stringify(S.gateways || [])),
        httpRoutes: JSON.parse(JSON.stringify(S.httpRoutes || [])),
        grpcRoutes: JSON.parse(JSON.stringify(S.grpcRoutes || [])),
        ciliumNetworkPolicies: JSON.parse(JSON.stringify(S.ciliumNetworkPolicies || [])),
        ciliumEgressGatewayPolicies: JSON.parse(JSON.stringify(S.ciliumEgressGatewayPolicies || [])),
        cephClusters: JSON.parse(JSON.stringify(S.cephClusters || [])),
        cephBlockPools: JSON.parse(JSON.stringify(S.cephBlockPools || [])),
        cephFilesystems: JSON.parse(JSON.stringify(S.cephFilesystems || [])),
        fcmIngresses: JSON.parse(JSON.stringify(S.fcmIngresses || [])),
        gitRepositories: JSON.parse(JSON.stringify(S.gitRepositories || [])),
        ociRepositories: JSON.parse(JSON.stringify(S.ociRepositories || [])),
        helmRepositories: JSON.parse(JSON.stringify(S.helmRepositories || [])),
        helmCharts: JSON.parse(JSON.stringify(S.helmCharts || [])),
        kustomizations: JSON.parse(JSON.stringify(S.kustomizations || [])),
        helmReleases: JSON.parse(JSON.stringify(S.helmReleases || [])),
        network: JSON.parse(JSON.stringify(S.network || { egressRelay: "" })),
        apiAudit: JSON.parse(JSON.stringify((S.apiAudit || []).slice(0, 100))),
        mesh: {
            url: S.mesh.url,
            autoConnect: S.mesh.autoConnect,
            token: S.mesh.token,
            contacts: JSON.parse(JSON.stringify(S.mesh.contacts || [])),
        },
        cas: {
            installed: JSON.parse(JSON.stringify(S.cas?.installed || [])),
            entitlements: JSON.parse(JSON.stringify(S.cas?.entitlements || [])),
        },
        storageSync: JSON.parse(JSON.stringify(S.storageSync || {})),
        wallet: {
            nodeId: S.wallet.nodeId || "",
            address: S.wallet.address || "",
            pub: S.wallet.pub || "",
            balanceMicros: Number(S.wallet.balanceMicros) || 0,
            lifetimeInMicros: Number(S.wallet.lifetimeInMicros) || 0,
            lifetimeOutMicros: Number(S.wallet.lifetimeOutMicros) || 0,
            config: JSON.parse(JSON.stringify(S.wallet.config || null)),
            transactions: JSON.parse(JSON.stringify((S.wallet.transactions || []).slice(0, 100))),
            intents: JSON.parse(JSON.stringify((S.wallet.intents || []).slice(0, 20))),
            withdrawals: JSON.parse(JSON.stringify((S.wallet.withdrawals || []).slice(0, 50))),
            updatedAt: Number(S.wallet.updatedAt) || 0,
        },
        meshTime: {
            address: S.meshTime.address || "",
            balanceMicros: Number(S.meshTime.balanceMicros) || 0,
            pendingSymbols: Number(S.meshTime.pendingSymbols) || 0,
            lifetimeSymbols: Number(S.meshTime.lifetimeSymbols) || 0,
            spentMicros: Number(S.meshTime.spentMicros) || 0,
            lifetimeOnlineMs: Number(S.meshTime.lifetimeOnlineMs) || 0,
            claimedMs: Number(S.meshTime.claimedMs) || 0,
            lastClaimAt: Number(S.meshTime.lastClaimAt) || 0,
            claimedLastMs: Number(S.meshTime.claimedLastMs) || 0,
            config: JSON.parse(JSON.stringify(S.meshTime.config || null)),
            rpcUrl: S.meshTime.rpcUrl || "https://api.devnet.solana.com",
            programId: S.meshTime.programId || "25rimnZMWVg8DjGKkPvZsxoPbcZ93hY81BVURhiiekmc",
            transactions: JSON.parse(JSON.stringify((S.meshTime.transactions || []).slice(0, 100))),
            updatedAt: Number(S.meshTime.updatedAt) || 0,
        },
        telephony: {
            numbers: JSON.parse(JSON.stringify((S.telephony?.numbers || []).slice(0, 16))),
            callLog: JSON.parse(JSON.stringify((S.telephony?.callLog || []).slice(0, 100))),
        },
        overlay: {
            reachRecords: JSON.parse(JSON.stringify((S.overlay?.reachRecords || []).slice(0, 16))),
        },
        exchange: {
            chain: JSON.parse(JSON.stringify((S.exchange?.chain || []).slice(-2000))),
            peerOffers: JSON.parse(JSON.stringify((S.exchange?.peerOffers || []).slice(0, 200))),
            peerProfiles: JSON.parse(JSON.stringify((S.exchange?.peerProfiles || []).slice(0, 100))),
            cancelledOffers: (S.exchange?.cancelledOffers || []).slice(0, 500),
            trades: JSON.parse(JSON.stringify((S.exchange?.trades || []).slice(0, 100))),
            tokenMeta: JSON.parse(JSON.stringify(S.exchange?.tokenMeta || {})),
            profile: JSON.parse(JSON.stringify(S.exchange?.profile || { roles: [], capabilities: [], resources: [], name: "" })),
            chainError: S.exchange?.chainError || "",
            chainVerifiedAt: Number(S.exchange?.chainVerifiedAt) || 0,
            updatedAt: Number(S.exchange?.updatedAt) || 0,
        },
        marketplace: serializeMarketplaceState(S.marketplace),
        crosschain: serializeCrosschainState(S.crosschain),
    };
}
let saveTimer = null;
export function save() {
    /* A connected real cluster is a live projection; never persist it over the
     * local browser-native cluster snapshot in IndexedDB. */
    if (S.clusterSource === "real")
        return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
        saveTimer = null;
        void idbPut("cluster", serialize(), "state");
    }, 120);
}
export async function flushSave() {
    if (S.clusterSource === "real")
        return;
    clearTimeout(saveTimer);
    saveTimer = null;
    await idbPut("cluster", serialize(), "state");
}
/* ============================================================
   Volume files — persisted in IndexedDB, cached in memory
   ============================================================ */
const VOL_FILES = new Map();
const [volRev, setVolRev] = createSignal(0);
export { volRev };
export function bumpVol() {
    setVolRev((v) => v + 1);
}
export function normalizeVolPath(p) {
    const parts = String(p == null ? "" : p).split("/").filter(Boolean);
    return "/" + parts.join("/");
}
function volKey(ns, name, path) {
    const p = normalizeVolPath(path);
    return ns + "/" + name + (p === "/" ? "" : p);
}
export function volGet(ns, name, path) {
    const f = VOL_FILES.get(volKey(ns, name, path));
    return f ? f.content : null;
}
export function volList(ns, name, dir = "/") {
    const base = normalizeVolPath(dir);
    const prefix = ns + "/" + name + (base === "/" ? "/" : base + "/");
    const out = new Map();
    for (const [k, v] of VOL_FILES) {
        if (!k.startsWith(prefix))
            continue;
        const rest = k.slice(prefix.length);
        if (!rest)
            continue;
        const i = rest.indexOf("/");
        if (i < 0) {
            out.set(rest, {
                name: rest, dir: false,
                path: (base === "/" ? "" : base) + "/" + rest,
                size: v.content.length, updatedAt: v.updatedAt,
            });
        }
        else {
            const d = rest.slice(0, i);
            if (!out.has(d))
                out.set(d, { name: d, dir: true, path: (base === "/" ? "" : base) + "/" + d, size: null, updatedAt: null });
        }
    }
    return Array.from(out.values()).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
}
let fsMirror = null;
export function setFsMirror(m) {
    fsMirror = m;
}
let storageChangeHook = null;
/** Register a debounced callback fired whenever stored volume files change. */
export function setStorageChangeHook(fn) {
    storageChangeHook = typeof fn === "function" ? fn : null;
}
function notifyStorageChange(kind, detail) {
    try {
        if (storageChangeHook)
            storageChangeHook(kind, detail || {});
    }
    catch {
        /* sync hooks must never break local writes */
    }
}
const MAX_TOMBSTONES = 1000;
const TOMBSTONE_TTL_MS = 45 * 24 * 60 * 60 * 1000;
function pruneTombstones(st) {
    if (!st || !st.tombstones)
        return;
    const entries = Object.entries(st.tombstones);
    if (entries.length <= MAX_TOMBSTONES)
        return;
    const cutoff = now() - TOMBSTONE_TTL_MS;
    const kept = entries
        .filter(([, ts]) => Number(ts) >= cutoff)
        .sort((a, b) => Number(b[1]) - Number(a[1]))
        .slice(0, MAX_TOMBSTONES);
    st.tombstones = Object.fromEntries(kept);
}
function ensureStorageSyncState() {
    if (!S.storageSync || typeof S.storageSync !== "object") {
        S.storageSync = { enabled: true, autoSync: true, lastSyncAt: 0, lastPeerId: "", lastResult: "", peers: {}, tombstones: {}, persisted: false };
    }
    if (!S.storageSync.tombstones || typeof S.storageSync.tombstones !== "object")
        S.storageSync.tombstones = {};
    if (!S.storageSync.peers || typeof S.storageSync.peers !== "object")
        S.storageSync.peers = {};
    return S.storageSync;
}
function noteTombstone(key, ts) {
    const st = ensureStorageSyncState();
    const prev = Number(st.tombstones[key] || 0);
    if (ts > prev)
        st.tombstones[key] = ts;
    pruneTombstones(st);
}
function clearTombstone(key) {
    const st = S.storageSync;
    if (!st || !st.tombstones || st.tombstones[key] == null)
        return false;
    delete st.tombstones[key];
    return true;
}
export function volWrite(ns, name, path, content) {
    const p = normalizeVolPath(path);
    if (p === "/")
        return false;
    const key = ns + "/" + name + p;
    const entry = { ns, name, path: p, content: String(content), updatedAt: now() };
    VOL_FILES.set(key, { content: entry.content, updatedAt: entry.updatedAt });
    void idbPut("volumeFiles", entry, key);
    if (clearTombstone(key))
        save();
    if (fsMirror)
        fsMirror.writeVol(ns, name, p, entry.content);
    bumpVol();
    notifyStorageChange("write", { key, ns, name, path: p, updatedAt: entry.updatedAt });
    return true;
}
export function volRemove(ns, name, path) {
    const p = normalizeVolPath(path);
    const exact = volKey(ns, name, p);
    const ts = now();
    let removed = false;
    for (const k of Array.from(VOL_FILES.keys())) {
        if (p === "/" ? k.startsWith(ns + "/" + name + "/") : (k === exact || k.startsWith(exact + "/"))) {
            VOL_FILES.delete(k);
            void idbDel("volumeFiles", k);
            noteTombstone(k, ts);
            removed = true;
        }
    }
    if (removed) {
        save();
        if (fsMirror)
            fsMirror.removeVol(ns, name, p);
        bumpVol();
        notifyStorageChange("remove", { ns, name, path: p });
    }
    return removed;
}
export function volRemoveAll(ns, name) {
    const prefix = ns + "/" + name + "/";
    const ts = now();
    let removed = false;
    for (const k of Array.from(VOL_FILES.keys())) {
        if (k.startsWith(prefix)) {
            VOL_FILES.delete(k);
            void idbDel("volumeFiles", k);
            noteTombstone(k, ts);
            removed = true;
        }
    }
    if (removed)
        save();
    if (fsMirror)
        fsMirror.removeVol(ns, name, "/");
    bumpVol();
    if (removed)
        notifyStorageChange("remove", { ns, name, path: "/" });
}
/** Merge one remote volume file with last-write-wins semantics. */
export function volImportFile(file) {
    if (!file || typeof file !== "object")
        return false;
    const ns = String(file.ns || "").trim();
    const name = String(file.name || "").trim();
    const p = normalizeVolPath(file.path);
    if (!ns || !name || p === "/")
        return false;
    const key = ns + "/" + name + p;
    const ts = Math.max(1, Number(file.updatedAt) || 0);
    const st = ensureStorageSyncState();
    if (Number(st.tombstones[key] || 0) >= ts)
        return false;
    const cur = VOL_FILES.get(key);
    if (cur && cur.updatedAt > ts)
        return false;
    const content = String(file.content == null ? "" : file.content);
    if (cur && cur.content === content && cur.updatedAt === ts)
        return false;
    VOL_FILES.set(key, { content, updatedAt: ts });
    void idbPut("volumeFiles", { ns, name, path: p, content, updatedAt: ts }, key);
    if (st.tombstones[key] != null)
        delete st.tombstones[key];
    if (fsMirror)
        fsMirror.writeVol(ns, name, p, content);
    bumpVol();
    notifyStorageChange("import", { key, ns, name, path: p, updatedAt: ts, remote: true });
    return true;
}
/** Apply a remote delete marker to one stored volume file. */
export function volApplyTombstone(key, deletedAt) {
    const k = String(key || "");
    if (!k)
        return false;
    const ts = Math.max(1, Number(deletedAt) || 0);
    const st = ensureStorageSyncState();
    const cur = VOL_FILES.get(k);
    let changed = false;
    if (cur && cur.updatedAt <= ts) {
        VOL_FILES.delete(k);
        void idbDel("volumeFiles", k);
        const parts = k.split("/");
        const ns = parts[0];
        const name = parts[1];
        const p = "/" + parts.slice(2).join("/");
        if (fsMirror && ns && name)
            fsMirror.removeVol(ns, name, p || "/");
        changed = true;
    }
    if ((!cur || cur.updatedAt <= ts) && ts > Number(st.tombstones[k] || 0))
        st.tombstones[k] = ts;
    pruneTombstones(st);
    if (changed) {
        bumpVol();
        notifyStorageChange("tombstone", { key: k, deletedAt: ts, remote: true });
    }
    return changed;
}
export function volEntries(ns, name) {
    const prefix = ns + "/" + name + "/";
    const res = [];
    for (const k of VOL_FILES.keys()) {
        if (k.startsWith(prefix))
            res.push(k.slice(prefix.length - 1));
    }
    return res.sort();
}
export function volBytes(ns, name) {
    const prefix = ns + "/" + name + "/";
    let n = 0;
    for (const [k, v] of VOL_FILES)
        if (k.startsWith(prefix))
            n += v.content.length;
    return n;
}
/* Reconcile files written inside the VM (terminal, Node scripts, containers)
   back into the persisted cache. keepKeys protects in-flight UI writes. */
export function syncDiskVolumes(files, keepKeys) {
    const seen = new Set();
    let changed = false;
    for (const f of files) {
        const p = normalizeVolPath(f.path);
        const key = volKey(f.ns, f.name, p);
        seen.add(key);
        const cur = VOL_FILES.get(key);
        if (!cur || cur.content !== f.content) {
            const entry = { ns: f.ns, name: f.name, path: p, content: f.content, updatedAt: now() };
            VOL_FILES.set(key, { content: entry.content, updatedAt: entry.updatedAt });
            void idbPut("volumeFiles", entry, key);
            changed = true;
        }
    }
    for (const k of Array.from(VOL_FILES.keys())) {
        if (seen.has(k) || (keepKeys && keepKeys.has(k)))
            continue;
        VOL_FILES.delete(k);
        void idbDel("volumeFiles", k);
        changed = true;
    }
    if (changed) {
        bumpVol();
        notifyStorageChange("disk-sync", {});
    }
    return changed;
}
export function volFilesSnapshot() {
    return Array.from(VOL_FILES.entries()).map(([key, v]) => {
        const parts = key.split("/");
        const ns = parts[0];
        const name = parts[1];
        const path = "/" + parts.slice(2).join("/");
        return { key, ns, name, path, content: v.content, updatedAt: v.updatedAt };
    });
}
/* ============================================================
   Shell workspace VFS — persisted in IndexedDB
   ============================================================ */
const VFS_FILES = new Map();
export function vfsNormalize(p) {
    const parts = String(p == null ? "/" : p).split("/").filter(Boolean);
    return "/" + parts.join("/");
}
export function vfsRead(path) {
    const f = VFS_FILES.get(vfsNormalize(path));
    return f ? f.content : null;
}
export function vfsWrite(path, content) {
    const p = vfsNormalize(path);
    if (p === "/")
        return false;
    const entry = { path: p, content: String(content), updatedAt: now() };
    VFS_FILES.set(p, { content: entry.content, updatedAt: entry.updatedAt });
    void idbPut("fs", entry, p);
    if (fsMirror)
        fsMirror.writeVfs(p, entry.content);
    return true;
}
export function vfsDelete(path) {
    const p = vfsNormalize(path);
    let removed = false;
    for (const k of Array.from(VFS_FILES.keys())) {
        if (k === p || k.startsWith(p + "/")) {
            VFS_FILES.delete(k);
            void idbDel("fs", k);
            removed = true;
        }
    }
    if (removed && fsMirror)
        fsMirror.removeVfs(p);
    return removed;
}
export function syncDiskVfs(files, keepKeys) {
    const seen = new Set();
    let changed = false;
    for (const f of files) {
        const p = vfsNormalize(f.path);
        if (!p.startsWith("/work/"))
            continue;
        seen.add(p);
        const cur = VFS_FILES.get(p);
        if (!cur || cur.content !== f.content) {
            const entry = { path: p, content: f.content, updatedAt: now() };
            VFS_FILES.set(p, { content: entry.content, updatedAt: entry.updatedAt });
            void idbPut("fs", entry, p);
            changed = true;
        }
    }
    for (const k of Array.from(VFS_FILES.keys())) {
        if (!k.startsWith("/work/"))
            continue;
        if (seen.has(k) || (keepKeys && keepKeys.has(k)))
            continue;
        VFS_FILES.delete(k);
        void idbDel("fs", k);
        changed = true;
    }
    return changed;
}
export function vfsKeys() {
    return Array.from(VFS_FILES.keys());
}
export function vfsSnapshot() {
    return Array.from(VFS_FILES.entries()).map(([path, v]) => ({ path, content: v.content, updatedAt: v.updatedAt }));
}
/* ============================================================
   Host capability detection
   ============================================================ */
export async function detectHostProfile() {
    const nav = typeof navigator !== "undefined" ? navigator : {};
    const uaData = nav.userAgentData || {};
    let high = {};
    if (uaData && typeof uaData.getHighEntropyValues === "function") {
        try {
            high = (await uaData.getHighEntropyValues(["architecture", "bitness", "platformVersion", "model"])) || {};
        }
        catch {
            high = {};
        }
    }
    let est = {};
    try {
        if (nav.storage && typeof nav.storage.estimate === "function")
            est = (await nav.storage.estimate()) || {};
    }
    catch {
        est = {};
    }
    let persisted = false;
    try {
        if (nav.storage && typeof nav.storage.persisted === "function")
            persisted = !!(await nav.storage.persisted());
    }
    catch {
        persisted = false;
    }
    const opfs = !!(nav.storage && typeof nav.storage.getDirectory === "function");
    let nativeStorage = null;
    if (nativeStorageSupported()) {
        try {
            const res = await nativeStorageStatus();
            if (res && res.ok) {
                nativeStorage = {
                    platform: String(res.platform || "android"),
                    vaultDirName: String(res.vaultDirName || "vision-vault"),
                    generatedAt: Number(res.generatedAt) || now(),
                    roots: (Array.isArray(res.roots) ? res.roots : []).map((root) => ({
                        id: String(root?.id || ""),
                        kind: String(root?.kind || ""),
                        label: String(root?.label || ""),
                        available: root?.available !== false,
                        persisted: root?.persisted !== false,
                        revoked: !!root?.revoked,
                        usedBytes: Math.max(0, Number(root?.usedBytes) || 0),
                        totalBytes: Math.max(0, Number(root?.totalBytes) || 0),
                        freeBytes: Math.max(0, Number(root?.freeBytes) || 0),
                        error: typeof root?.error === "string" ? root.error : "",
                    })).filter((root) => root.id),
                };
            }
        }
        catch {
            nativeStorage = null;
        }
    }
    let gpu = "WebGL unavailable";
    try {
        if (typeof document !== "undefined" && typeof document.createElement === "function") {
            const cvs = document.createElement("canvas");
            const gl = cvs && (cvs.getContext("webgl2") || cvs.getContext("webgl"));
            if (gl) {
                const dbg = gl.getExtension("WEBGL_debug_renderer_info");
                try {
                    gpu = String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
                }
                catch {
                    gpu = "WebGL renderer";
                }
                const lose = gl.getExtension("WEBGL_lose_context");
                if (lose)
                    lose.loseContext();
            }
        }
    }
    catch {
        gpu = "WebGL unavailable";
    }
    const ua = String(nav.userAgent || "");
    const platform = String(uaData.platform || nav.platform || "");
    const osText = (platform + " " + ua).toLowerCase();
    const os = /mac|iphone|ipad|ipod/.test(osText) ? "darwin" : /win/.test(osText) ? "windows" : /android/.test(osText) ? "android" : "linux";
    const archText = (String(high.architecture || "") + " " + ua).toLowerCase();
    const arch = /arm|aarch64/.test(archText) ? "arm64" : "amd64";
    const quota = Number(est.quota) || 0;
    const usage = Number(est.usage) || 0;
    const languages = Array.isArray(nav.languages) && nav.languages.length
        ? nav.languages.join(", ")
        : String(nav.language || "en");
    const profile = {
        cores: Number(nav.hardwareConcurrency) || 4,
        memGb: Number(nav.deviceMemory) || 8,
        storageGb: quota > 0 ? Math.max(1, Math.round(quota / 1073741824)) : 0,
        quota,
        usage,
        storagePersisted: persisted,
        storageBackend: nativeStorage ? "android-native" : opfs ? "opfs" : "indexeddb",
        opfs,
        nativeStorage,
        gpu,
        os,
        arch,
        platform: platform || "unknown",
        ua: ua || "unknown",
        languages,
        touch: Number(nav.maxTouchPoints) || 0,
        detectedAt: now(),
    };
    if (S.storageSync && typeof S.storageSync === "object")
        S.storageSync.persisted = persisted;
    return profile;
}
/* ============================================================
   Node model
   ============================================================ */
export function makeNode(spec) {
    const name = spec.name;
    const os = spec.os || "linux";
    const arch = spec.arch || "amd64";
    const gpuCount = Math.max(0, parseInt(spec.gpuCount, 10) || 0);
    const gpuModel = gpuCount ? spec.gpuModel || "NVIDIA A10G" : "";
    const roles = spec.roles || ["worker"];
    const labels = Object.assign({
        "kubernetes.io/hostname": name,
        "kubernetes.io/os": os,
        "kubernetes.io/arch": arch,
        "beta.kubernetes.io/os": os,
        "beta.kubernetes.io/arch": arch,
        "topology.kubernetes.io/zone": spec.zone || "us-east-1a",
        "topology.kubernetes.io/region": spec.region || "us-east-1",
        "node.kubernetes.io/instance-type": spec.instanceType || "lens." + roles.join("-") + "." + spec.cpuCores + "x" + spec.memGi,
        "lenslite.io/internal-ip": spec.internalIP,
        "lenslite.io/gpu": gpuCount ? "true" : "false",
        "lenslite.io/gpu-count": String(gpuCount),
        "lenslite.io/gpu-model": gpuModel || "none",
        "lenslite.io/ram-gb": String(spec.memGi),
        "lenslite.io/storage-gb": String(spec.storageGi),
        "lenslite.io/storage-type": spec.storageType || "nvme",
        "lenslite.io/os": os,
        "lenslite.io/arch": arch,
        "lenslite.io/cpu-cores": String(spec.cpuCores),
    }, spec.labels || {});
    if (gpuCount) {
        labels["nvidia.com/gpu.present"] = "true";
        labels["nvidia.com/gpu.count"] = String(gpuCount);
        labels["nvidia.com/gpu.product"] = gpuModel;
    }
    roles.forEach((r) => {
        labels[r === "control-plane" ? "node-role.kubernetes.io/control-plane" : "node-role.kubernetes.io/" + r] = "";
    });
    const capacity = {
        cpu: String(spec.cpuCores),
        memory: spec.memGi + "Gi",
        pods: "110",
        "ephemeral-storage": spec.storageGi + "Gi",
    };
    if (gpuCount)
        capacity["nvidia.com/gpu"] = String(gpuCount);
    const taints = spec.taints ||
        (roles.indexOf("control-plane") >= 0 ? [{ key: "node-role.kubernetes.io/control-plane", effect: "NoSchedule" }] : []);
    return {
        id: spec.id || "node-" + name,
        name,
        roles: roles.slice(),
        status: spec.status || "Ready",
        unschedulable: !!spec.unschedulable,
        taints,
        createdAt: spec.createdAt || now() - 3 * 86400000,
        labels,
        addresses: [
            { type: "InternalIP", address: spec.internalIP },
            { type: "Hostname", address: name },
        ],
        capacity,
        allocatable: { ...capacity },
        conditions: [
            { type: "MemoryPressure", status: "False", reason: "KubeletHasSufficientMemory" },
            { type: "DiskPressure", status: "False", reason: "KubeletHasNoDiskPressure" },
            { type: "PIDPressure", status: "False", reason: "KubeletHasSufficientPID" },
            { type: "Ready", status: "True", reason: "KubeletReady", message: "kubelet is posting ready status" },
        ],
        nodeInfo: {
            machineID: "lens-" + name,
            systemUUID: "lens-" + name,
            bootID: "lens-" + name,
            kernelVersion: "6.8.0-lenslite",
            osImage: os === "linux" ? "Ubuntu 24.04.2 LTS" : os === "darwin" ? "macOS 15" : "Windows Server 2025",
            containerRuntimeVersion: "containerd://1.7.13",
            kubeletVersion: "v1.31.0-lenslite",
            kubeProxyVersion: "v1.31.0-lenslite",
            operatingSystem: os,
            architecture: arch,
        },
        podNet: spec.podNet != null ? spec.podNet : 0,
    };
}
export function defaultNodes(host) {
    host = host || {};
    const baseTime = now() - 6 * 86400000;
    const hCores = Math.max(2, host.cores || 4);
    const hMem = Math.max(4, host.memGb || 8);
    const hStorage = Math.max(64, Math.min(host.storageGb || 256, 4096));
    return [
        makeNode({
            name: "lens-control-1",
            roles: ["control-plane"],
            cpuCores: hCores,
            memGi: hMem,
            storageGi: hStorage,
            os: host.os || "linux",
            arch: host.arch || "amd64",
            internalIP: "10.42.0.10",
            zone: "us-east-1a",
            instanceType: "lens.control." + hCores + "x" + hMem,
            storageType: "nvme",
            createdAt: baseTime,
            podNet: 0,
            labels: {
                "lenslite.io/host-cores": String(host.cores || hCores),
                "lenslite.io/host-gpu": host.gpu || "unknown",
                "lenslite.io/host-languages": host.languages || "en",
            },
        }),
        makeNode({
            name: "lens-gpu-1",
            roles: ["worker"],
            cpuCores: 16,
            memGi: 64,
            storageGi: 2048,
            os: "linux",
            arch: host.arch || "amd64",
            internalIP: "10.42.0.21",
            zone: "us-east-1b",
            instanceType: "lens.gpu.xlarge",
            storageType: "nvme",
            gpuCount: 1,
            gpuModel: "NVIDIA A10G",
            createdAt: baseTime + 90000,
            podNet: 2,
        }),
        makeNode({
            name: "lens-worker-1",
            roles: ["worker"],
            cpuCores: 8,
            memGi: 32,
            storageGi: 1024,
            os: "linux",
            arch: host.arch || "amd64",
            internalIP: "10.42.0.22",
            zone: "us-east-1c",
            instanceType: "lens.general.medium",
            storageType: "ssd",
            createdAt: baseTime + 180000,
            podNet: 3,
        }),
    ];
}
export function defaultStorageClasses() {
    const t = now() - 6 * 86400000;
    return [
        {
            id: "sc-local-path", name: "local-path", provisioner: "rancher.io/local-path", reclaimPolicy: "Delete",
            volumeBindingMode: "WaitForFirstConsumer", allowVolumeExpansion: true, isDefault: true, createdAt: t,
        },
        {
            id: "sc-fast-ssd", name: "fast-ssd", provisioner: "lenslite.io/local-nvme", reclaimPolicy: "Retain",
            volumeBindingMode: "WaitForFirstConsumer", allowVolumeExpansion: true, isDefault: false, createdAt: t,
        },
        {
            id: "sc-shared-nfs", name: "shared-nfs", provisioner: "lenslite.io/nfs", reclaimPolicy: "Retain",
            volumeBindingMode: "Immediate", allowVolumeExpansion: true, isDefault: false, createdAt: t,
        },
    ];
}
export function ensureNodeShape(n) {
    if (n.capacity && n.labels && n.addresses)
        return n;
    const ip = (n.addresses || []).filter((a) => a.type === "InternalIP")[0];
    return makeNode({
        id: n.id, name: n.name, roles: n.roles || ["worker"], cpuCores: 8, memGi: 32, storageGi: 512,
        internalIP: ip ? ip.address : "10.42.0.30",
        os: (n.labels && n.labels["kubernetes.io/os"]) || "linux",
        arch: (n.labels && n.labels["kubernetes.io/arch"]) || "amd64",
        createdAt: n.createdAt, podNet: 3,
    });
}
export function applyLoaded(data) {
    S.ns = data.ns || "default";
    const legacyH = (() => { try {
        const v = parseFloat(localStorage.getItem("lenslite.term.heightPct") || "");
        return Number.isFinite(v) ? v : null;
    }
    catch {
        return null;
    } })();
    const legacyFont = (() => { try {
        const v = parseInt(localStorage.getItem("lenslite.term.fontSize") || "", 10);
        return Number.isFinite(v) ? v : null;
    }
    catch {
        return null;
    } })();
    const uiSaved = data.ui || {};
    S.ui.nsAll = uiSaved.nsAll === undefined ? true : !!uiSaved.nsAll;
    const dash = uiSaved.dashboard || {};
    const defaultPinned = ["chats", "contacts", "apps", "studio", "wallet", "devices"];
    S.ui.dashboard = {
        pinned: Array.isArray(dash.pinned) ? dash.pinned.filter((x) => typeof x === "string").slice(0, 24) : defaultPinned.slice(),
        widgets: Object.assign({ health: true, resources: true, devices: true, chats: true, apps: true, activity: true }, dash.widgets || {}),
        appOrder: Array.isArray(dash.appOrder) ? dash.appOrder.filter((x) => typeof x === "string").slice(0, 100) : [],
        appPrefs: dash.appPrefs && typeof dash.appPrefs === "object" ? JSON.parse(JSON.stringify(dash.appPrefs)) : {},
    };
    S.ui.activeAppId = null;
    const t = uiSaved.terminal || {};
    const h = Number(t.heightPct);
    const f = Number(t.fontSize);
    const open = t.open === true || data.view === "terminal";
    S.ui.terminal = {
        heightPct: Math.max(22, Math.min(100, Math.round((Number.isFinite(h) && h > 0 ? h : legacyH ?? 56) * 10) / 10)),
        minimized: !!t.minimized,
        open,
        fontSize: Math.max(9, Math.min(28, Number.isFinite(f) && f > 0 ? Math.round(f) : legacyFont ?? 13)),
        tab: ["logs", "events", "data"].includes(t.tab) ? t.tab : "shell",
        logSource: ["pod", "device", "signal", "boot"].includes(t.logSource) ? t.logSource : "pod",
        logPod: typeof t.logPod === "string" ? t.logPod : null,
        dataView: ["pods", "deployments", "services", "volumes", "nodes", "devices", "storage"].includes(t.dataView) ? t.dataView : "pods",
    };
    if (open)
        S.view = "terminal";
    S.namespaces = Array.isArray(data.namespaces) && data.namespaces.length ? data.namespaces.slice() : S.namespaces;
    S.namespaceMeta = data.namespaceMeta || {};
    S.deployments = (data.deployments || []).map((d) => ({
        ...d,
        env: d.env || {},
        mounts: d.mounts || [],
        resources: Object.assign({ cpu: "100m", memory: "128Mi", gpu: 0 }, d.resources || {}),
        createdAt: d.createdAt || now(),
        status: "Applied",
    }));
    S.services = (data.services || []).map((s) => ({ ...s, createdAt: s.createdAt || now() }));
    S.nodes = (data.nodes || []).map((n) => ensureNodeShape(n));
    S.volumes = (data.volumes || []).map((v) => ({
        ...v, accessModes: v.accessModes || ["ReadWriteOnce"], status: v.status || "Bound",
    }));
    S.storageClasses = (data.storageClasses || []).map((sc) => ({ ...sc }));
    S.events = Array.isArray(data.events) ? data.events.slice() : [];
    S.access = Array.isArray(data.access) ? data.access.slice() : [];
    S.device = Object.assign({ id: "", name: "", pub: "", createdAt: 0, platform: "", fpUserId: "", fpTemplateId: "", fpVerifiedAt: 0 }, data.device || {});
    S.devices = Array.isArray(data.devices) ? JSON.parse(JSON.stringify(data.devices)) : [];
    S.contacts = Array.isArray(data.contacts) ? JSON.parse(JSON.stringify(data.contacts)) : [];
    S.chats = Array.isArray(data.chats) ? JSON.parse(JSON.stringify(data.chats)) : [];
    S.messages = Array.isArray(data.messages) ? JSON.parse(JSON.stringify(data.messages)) : [];
    S.invites = Array.isArray(data.invites) ? JSON.parse(JSON.stringify(data.invites.map((i) => ({ ...i, pc: undefined, dc: undefined })))) : [];
    S.deviceLog = Array.isArray(data.deviceLog) ? data.deviceLog.slice() : [];
    S.signalLog = Array.isArray(data.signalLog) ? data.signalLog.slice() : [];
    S.wasiImages = Array.isArray(data.wasiImages) ? JSON.parse(JSON.stringify(data.wasiImages)) : [];
    S.serviceAccounts = Array.isArray(data.serviceAccounts) ? JSON.parse(JSON.stringify(data.serviceAccounts)) : [];
    S.clusterRoles = Array.isArray(data.clusterRoles) ? JSON.parse(JSON.stringify(data.clusterRoles)) : [];
    S.roles = Array.isArray(data.roles) ? JSON.parse(JSON.stringify(data.roles)) : [];
    S.clusterRoleBindings = Array.isArray(data.clusterRoleBindings) ? JSON.parse(JSON.stringify(data.clusterRoleBindings)) : [];
    S.roleBindings = Array.isArray(data.roleBindings) ? JSON.parse(JSON.stringify(data.roleBindings)) : [];
    S.secrets = Array.isArray(data.secrets) ? JSON.parse(JSON.stringify(data.secrets)) : [];
    S.configMaps = Array.isArray(data.configMaps) ? JSON.parse(JSON.stringify(data.configMaps)) : [];
    S.validatingWebhooks = Array.isArray(data.validatingWebhooks) ? JSON.parse(JSON.stringify(data.validatingWebhooks)) : [];
    S.mutatingWebhooks = Array.isArray(data.mutatingWebhooks) ? JSON.parse(JSON.stringify(data.mutatingWebhooks)) : [];
    S.certificates = Array.isArray(data.certificates) ? JSON.parse(JSON.stringify(data.certificates)) : [];
    S.certificateRequests = Array.isArray(data.certificateRequests) ? JSON.parse(JSON.stringify(data.certificateRequests)) : [];
    S.issuers = Array.isArray(data.issuers) ? JSON.parse(JSON.stringify(data.issuers)) : [];
    S.clusterIssuers = Array.isArray(data.clusterIssuers) ? JSON.parse(JSON.stringify(data.clusterIssuers)) : [];
    S.gatewayClasses = Array.isArray(data.gatewayClasses) ? JSON.parse(JSON.stringify(data.gatewayClasses)) : [];
    S.gateways = Array.isArray(data.gateways) ? JSON.parse(JSON.stringify(data.gateways)) : [];
    S.httpRoutes = Array.isArray(data.httpRoutes) ? JSON.parse(JSON.stringify(data.httpRoutes)) : [];
    S.grpcRoutes = Array.isArray(data.grpcRoutes) ? JSON.parse(JSON.stringify(data.grpcRoutes)) : [];
    S.ciliumNetworkPolicies = Array.isArray(data.ciliumNetworkPolicies) ? JSON.parse(JSON.stringify(data.ciliumNetworkPolicies)) : [];
    S.ciliumEgressGatewayPolicies = Array.isArray(data.ciliumEgressGatewayPolicies) ? JSON.parse(JSON.stringify(data.ciliumEgressGatewayPolicies)) : [];
    S.cephClusters = Array.isArray(data.cephClusters) ? JSON.parse(JSON.stringify(data.cephClusters)) : [];
    S.cephBlockPools = Array.isArray(data.cephBlockPools) ? JSON.parse(JSON.stringify(data.cephBlockPools)) : [];
    S.cephFilesystems = Array.isArray(data.cephFilesystems) ? JSON.parse(JSON.stringify(data.cephFilesystems)) : [];
    S.fcmIngresses = Array.isArray(data.fcmIngresses) ? JSON.parse(JSON.stringify(data.fcmIngresses)) : [];
    S.gitRepositories = Array.isArray(data.gitRepositories) ? JSON.parse(JSON.stringify(data.gitRepositories)) : [];
    S.ociRepositories = Array.isArray(data.ociRepositories) ? JSON.parse(JSON.stringify(data.ociRepositories)) : [];
    S.helmRepositories = Array.isArray(data.helmRepositories) ? JSON.parse(JSON.stringify(data.helmRepositories)) : [];
    S.helmCharts = Array.isArray(data.helmCharts) ? JSON.parse(JSON.stringify(data.helmCharts)) : [];
    S.kustomizations = Array.isArray(data.kustomizations) ? JSON.parse(JSON.stringify(data.kustomizations)) : [];
    S.helmReleases = Array.isArray(data.helmReleases) ? JSON.parse(JSON.stringify(data.helmReleases)) : [];
    S.network = { egressRelay: (() => {
            const relay = data.network && typeof data.network.egressRelay === "string" ? data.network.egressRelay.trim() : "";
            return relay && relay !== "/api/egress" ? relay : "";
        })() };
    S.apiAudit = Array.isArray(data.apiAudit) ? data.apiAudit.slice(0, 100) : [];
    const m = data.mesh || {};
    S.mesh = Object.assign(S.mesh, {
        url: typeof m.url === "string" && m.url ? m.url : DEFAULT_MESH_URL,
        autoConnect: m.autoConnect !== false,
        token: typeof m.token === "string" ? m.token : S.mesh.token,
        contacts: Array.isArray(m.contacts) ? JSON.parse(JSON.stringify(m.contacts)) : [],
        status: "disconnected",
        error: "",
        onion: "",
        serviceId: "",
        connectedAt: 0,
        lastErrorAt: 0,
        lastProbe: null,
        stats: { inbound: 0, outbound: 0 },
    });
    const c = data.cas || {};
    S.cas = {
        packages: [],
        installed: Array.isArray(c.installed) ? JSON.parse(JSON.stringify(c.installed)) : [],
        entitlements: Array.isArray(c.entitlements) ? JSON.parse(JSON.stringify(c.entitlements)) : [],
    };
    const ss = data.storageSync && typeof data.storageSync === "object" ? data.storageSync : {};
    S.storageSync = {
        enabled: ss.enabled !== false,
        autoSync: ss.autoSync !== false,
        lastSyncAt: Number(ss.lastSyncAt) || 0,
        lastPeerId: typeof ss.lastPeerId === "string" ? ss.lastPeerId : "",
        lastResult: typeof ss.lastResult === "string" ? ss.lastResult.slice(0, 240) : "",
        peers: ss.peers && typeof ss.peers === "object" ? JSON.parse(JSON.stringify(ss.peers)) : {},
        tombstones: ss.tombstones && typeof ss.tombstones === "object" ? JSON.parse(JSON.stringify(ss.tombstones)) : {},
        persisted: !!ss.persisted,
    };
    pruneTombstones(S.storageSync);
    const w = data.wallet || {};
    const walletInt = (v) => (Number.isSafeInteger(Number(v)) && Number(v) >= 0 ? Number(v) : 0);
    S.wallet = {
        nodeId: typeof w.nodeId === "string" ? w.nodeId : "",
        address: typeof w.address === "string" ? w.address : "",
        pub: typeof w.pub === "string" ? w.pub : "",
        balanceMicros: walletInt(w.balanceMicros),
        lifetimeInMicros: walletInt(w.lifetimeInMicros),
        lifetimeOutMicros: walletInt(w.lifetimeOutMicros),
        config: w.config && typeof w.config === "object" ? JSON.parse(JSON.stringify(w.config)) : null,
        transactions: Array.isArray(w.transactions) ? JSON.parse(JSON.stringify(w.transactions.slice(0, 100))) : [],
        intents: Array.isArray(w.intents) ? JSON.parse(JSON.stringify(w.intents.slice(0, 20))) : [],
        withdrawals: Array.isArray(w.withdrawals) ? JSON.parse(JSON.stringify(w.withdrawals.slice(0, 50))) : [],
        loaded: false,
        syncing: false,
        updatedAt: Number(w.updatedAt) || 0,
        error: "",
    };
    const mt = data.meshTime || {};
    const timeInt = (v) => (Number.isSafeInteger(Number(v)) && Number(v) >= 0 ? Number(v) : 0);
    S.meshTime = {
        address: typeof mt.address === "string" ? mt.address : "",
        balanceMicros: timeInt(mt.balanceMicros),
        pendingSymbols: timeInt(mt.pendingSymbols),
        lifetimeSymbols: timeInt(mt.lifetimeSymbols),
        spentMicros: timeInt(mt.spentMicros),
        sessionMs: 0,
        lifetimeOnlineMs: timeInt(mt.lifetimeOnlineMs),
        claimedMs: timeInt(mt.claimedMs),
        lastClaimAt: timeInt(mt.lastClaimAt),
        claimedLastMs: timeInt(mt.claimedLastMs),
        online: false,
        binding: "",
        gateway: null,
        config: mt.config && typeof mt.config === "object"
            ? {
                mint: typeof mt.config.mint === "string" ? mt.config.mint : "",
                microsPerMs: timeInt(mt.config.microsPerMs),
                microsPerSymbol: timeInt(mt.config.microsPerSymbol),
                maxClaimMs: timeInt(mt.config.maxClaimMs),
                minWitnesses: Math.max(1, Math.min(16, timeInt(mt.config.minWitnesses) || 1)),
                bump: Number(mt.config.bump) || 0,
                mintBump: Number(mt.config.mintBump) || 0,
                version: Number(mt.config.version) || 0,
            }
            : null,
        rpcUrl: typeof mt.rpcUrl === "string" && mt.rpcUrl ? mt.rpcUrl : "https://api.devnet.solana.com",
        programId: typeof mt.programId === "string" && mt.programId ? mt.programId : "25rimnZMWVg8DjGKkPvZsxoPbcZ93hY81BVURhiiekmc",
        transactions: Array.isArray(mt.transactions) ? JSON.parse(JSON.stringify(mt.transactions.slice(0, 100))) : [],
        loaded: false,
        syncing: false,
        claiming: false,
        settling: false,
        updatedAt: Number(mt.updatedAt) || 0,
        error: "",
    };
    const tel = data.telephony || {};
    S.telephony = {
        numbers: Array.isArray(tel.numbers) ? JSON.parse(JSON.stringify(tel.numbers.slice(0, 16))) : [],
        callLog: Array.isArray(tel.callLog) ? JSON.parse(JSON.stringify(tel.callLog.slice(0, 100))) : [],
    };
    const ov = data.overlay || {};
    S.overlay = {
        reachRecords: Array.isArray(ov.reachRecords) ? JSON.parse(JSON.stringify(ov.reachRecords.slice(0, 16))) : [],
    };
    const ex = data.exchange && typeof data.exchange === "object" ? data.exchange : {};
    const profile = ex.profile && typeof ex.profile === "object" ? ex.profile : {};
    S.exchange = {
        chain: Array.isArray(ex.chain) ? JSON.parse(JSON.stringify(ex.chain.slice(-2000))) : [],
        peerOffers: Array.isArray(ex.peerOffers) ? JSON.parse(JSON.stringify(ex.peerOffers.slice(0, 200))) : [],
        peerProfiles: Array.isArray(ex.peerProfiles) ? JSON.parse(JSON.stringify(ex.peerProfiles.slice(0, 100))) : [],
        cancelledOffers: Array.isArray(ex.cancelledOffers) ? ex.cancelledOffers.filter((x) => typeof x === "string").slice(0, 500) : [],
        trades: Array.isArray(ex.trades) ? JSON.parse(JSON.stringify(ex.trades.slice(0, 100))) : [],
        tokenMeta: ex.tokenMeta && typeof ex.tokenMeta === "object" && !Array.isArray(ex.tokenMeta) ? JSON.parse(JSON.stringify(ex.tokenMeta)) : {},
        profile: {
            roles: Array.isArray(profile.roles) ? profile.roles.filter((x) => typeof x === "string").slice(0, 16) : [],
            capabilities: Array.isArray(profile.capabilities) ? profile.capabilities.filter((x) => typeof x === "string").slice(0, 32) : [],
            resources: Array.isArray(profile.resources) ? JSON.parse(JSON.stringify(profile.resources.slice(0, 16))) : [],
            name: typeof profile.name === "string" ? profile.name.slice(0, 64) : "",
        },
        chainError: typeof ex.chainError === "string" ? ex.chainError.slice(0, 240) : "",
        chainVerifiedAt: Number(ex.chainVerifiedAt) || 0,
        updatedAt: Number(ex.updatedAt) || 0,
        syncing: false,
    };
    S.marketplace = hydrateMarketplaceState(data.marketplace);
    S.crosschain = hydrateCrosschainState(data.crosschain);
}
let stateHydratePromise = null;
let runtimeFilesLoaded = false;
let runtimeFilesPromise = null;
/** Read the persisted cluster document from IndexedDB and apply it to S. */
export function hydrateClusterState() {
    if (!stateHydratePromise) {
        stateHydratePromise = (async () => {
            await openDatabase();
            let data = await idbGet("cluster", "state");
            let had = false;
            if (!data) {
                try {
                    const raw = localStorage.getItem(LEGACY_LS_KEY);
                    if (raw) {
                        data = JSON.parse(raw);
                        localStorage.removeItem(LEGACY_LS_KEY);
                    }
                }
                catch {
                    data = null;
                }
            }
            if (data && (Array.isArray(data.deployments) || (data.cluster && Array.isArray(data.cluster.deployments)))) {
                applyLoaded(data.cluster || data);
                had = true;
            }
            bumpVol();
            return had;
        })();
        stateHydratePromise.catch(() => {
            stateHydratePromise = null;
        });
    }
    return stateHydratePromise;
}
/** Load persisted volume files and terminal workspace files on demand. */
export function loadRuntimeFiles() {
    if (runtimeFilesLoaded)
        return Promise.resolve();
    if (!runtimeFilesPromise) {
        runtimeFilesPromise = (async () => {
            await openDatabase();
            const vf = await idbAll("volumeFiles");
            vf.forEach((f) => {
                VOL_FILES.set(f.ns + "/" + f.name + f.path, { content: f.content, updatedAt: f.updatedAt });
            });
            const fsFiles = await idbAll("fs");
            fsFiles.forEach((f) => {
                VFS_FILES.set(f.path, { content: f.content, updatedAt: f.updatedAt });
            });
            runtimeFilesLoaded = true;
            bumpVol();
        })();
        runtimeFilesPromise.catch(() => {
            runtimeFilesPromise = null;
        });
    }
    return runtimeFilesPromise;
}
export async function loadAll() {
    const had = await hydrateClusterState();
    await loadRuntimeFiles();
    return had;
}
const SEED_FILES = {
    "/work/manifests/greeter.yaml": `apiVersion: apps/v1
kind: Deployment
metadata:
  name: greeter
  labels:
    app: greeter
spec:
  replicas: 1
  selector:
    matchLabels:
      app: greeter
  template:
    metadata:
      labels:
        app: greeter
    spec:
      containers:
        - name: greeter
          image: lens/hello-node:latest
          ports:
            - containerPort: 3000
          env:
            - name: GREETING
              value: hello from kubectl
---
apiVersion: v1
kind: Service
metadata:
  name: greeter
spec:
  type: ClusterIP
  selector:
    app: greeter
  ports:
    - port: 80
      targetPort: 3000
`,
    "/work/manifests/worker.yaml": `apiVersion: apps/v1
kind: Deployment
metadata:
  name: worker
spec:
  replicas: 1
  selector:
    matchLabels:
      app: worker
  template:
    metadata:
      labels:
        app: worker
    spec:
      containers:
        - name: worker
          image: lens/worker:latest
          env:
            - name: JOB_INTERVAL_MS
              value: "2500"
`,
    "/work/manifests/storage-demo.yaml": `apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: reports
  namespace: default
spec:
  accessModes:
    - ReadWriteOnce
  resources:
    requests:
      storage: 2Gi
  storageClassName: fast-ssd
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: reports-web
  namespace: default
spec:
  replicas: 1
  selector:
    matchLabels:
      app: reports-web
  template:
    metadata:
      labels:
        app: reports-web
    spec:
      containers:
        - name: reports-web
          image: lens/static-site:latest
          ports:
            - containerPort: 3000
          volumeMounts:
            - name: reports
              mountPath: /data
      volumes:
        - name: reports
          persistentVolumeClaim:
            claimName: reports
`,
    "/work/hello.js": `// Runs as a Node.js process on the cluster runtime.
// Try: node hello.js
//      node -e "console.log(process.version, process.cwd())"
//      node -e "const fs = require('fs'); console.log(fs.readdirSync('/volumes/default/web-content'))"
const os = require('os');
console.log('hello from', process.version, 'on', os.platform() + '/' + os.arch());
console.log('cwd:', process.cwd());
console.log('argv:', process.argv.join(' '));
`,
    "/work/fetch.js": `// fetch() is the standard Fetch API.
const res = await fetch('https://example.com/');
console.log('GET https://example.com/ ->', res.status, res.statusText);
`,
    "/work/README.md": `# /work — shell workspace

Everything under /work is persisted in IndexedDB. Mounted PersistentVolumeClaims
are visible under /volumes/<namespace>/<claim>/.

  kubectl get nodes -o wide
  kubectl get pvc -A
  kubectl describe node lens-gpu-1
  kubectl top nodes
  cat /volumes/default/web-content/config.json
  echo "hello" > /volumes/default/web-content/hello.txt
  node hello.js
  node -e "const fs = require('fs'); console.log(fs.readdirSync('/volumes/default/web-content'))"
`,
};
export function seedVfsIfNeeded() {
    const empty = VFS_FILES.size === 0;
    if (!empty)
        return;
    Object.keys(SEED_FILES).forEach((path) => vfsWrite(path, SEED_FILES[path]));
}
export async function exportBundle() {
    await flushSave();
    const cluster = await idbGet("cluster", "state");
    return {
        format: "lenslite-export",
        version: 2,
        savedAt: now(),
        cluster: cluster || serialize(),
        volumeFiles: volFilesSnapshot(),
        fs: vfsSnapshot(),
    };
}
export async function importBundle(parsed) {
    if (!parsed || typeof parsed !== "object")
        throw new Error("not a Vision export");
    const legacy = Array.isArray(parsed.deployments);
    if (!legacy && !parsed.cluster)
        throw new Error("missing cluster state");
    await openDatabase();
    await idbClear("cluster");
    await idbPut("cluster", legacy ? parsed : parsed.cluster, "state");
    if (Array.isArray(parsed.volumeFiles)) {
        await idbClear("volumeFiles");
        for (const f of parsed.volumeFiles) {
            const key = f.key || f.ns + "/" + f.name + f.path;
            await idbPut("volumeFiles", { ns: f.ns, name: f.name, path: f.path, content: f.content, updatedAt: f.updatedAt || now() }, key);
        }
    }
    if (Array.isArray(parsed.fs)) {
        await idbClear("fs");
        for (const f of parsed.fs) {
            await idbPut("fs", { path: f.path, content: f.content, updatedAt: f.updatedAt || now() }, f.path);
        }
    }
}
export async function resetAllData() {
    if (!db)
        await openDatabase();
    await Promise.all([
        idbClear("cluster"), idbClear("volumeFiles"), idbClear("fs"),
        idbClear("nodeEtcd"), idbClear("nodeWorker"),
    ]);
    try {
        localStorage.removeItem(LEGACY_LS_KEY);
    }
    catch {
        /* noop */
    }
}
/* ============================================================
   Events
   ============================================================ */
export function logEvent(kind, reason, obj, msg, ns) {
    S.events.unshift({ id: uid("ev"), ts: now(), kind, reason, obj, msg, ns: ns || S.ns });
}
/* ============================================================
   Selectors
   ============================================================ */
export const podsOf = (dep) => S.pods.filter((p) => p.depId === dep.id && p.status !== "Terminating");
export const runningPodsOf = (dep) => S.pods.filter((p) => p.depId === dep.id && p.status === "Running");
export const servicesFor = (dep) => S.services.filter((s) => s.depId === dep.id || (s.ns === dep.ns && s.depName === dep.name));
export const deploymentById = (id) => S.deployments.find((d) => d.id === id);
export const serviceById = (id) => S.services.find((s) => s.id === id);
export const podById = (id) => S.pods.find((p) => p.id === id);
export const nodeByName = (name) => S.nodes.find((n) => n.name === name);
export const nodeById = (id) => S.nodes.find((n) => n.id === id);
export const volumeById = (id) => S.volumes.find((v) => v.id === id);
export const storageClassById = (id) => S.storageClasses.find((sc) => sc.id === id);
export function nodeInternalIP(node) {
    const a = (node.addresses || []).find((x) => x.type === "InternalIP");
    return a ? a.address : "10.42.0.1";
}
export function nodeCapacity(node) {
    const cap = node.allocatable || node.capacity || {};
    return {
        cpu: cpuMillis(cap.cpu || 0),
        mem: memBytes(cap.memory || 0),
        gpu: parseInt(cap["nvidia.com/gpu"] || 0, 10),
        pods: parseInt(cap.pods || 110, 10),
        storage: memBytes(cap["ephemeral-storage"] || 0),
    };
}
export function depResources(dep) {
    const r = (dep && dep.resources) || {};
    return {
        cpu: cpuMillis(r.cpu || "100m"),
        mem: memBytes(r.memory || "128Mi"),
        gpu: parseInt(r.gpu, 10) || 0,
    };
}
export function nodeUsed(nodeName, excludePodId) {
    let cpu = 0, mem = 0, gpu = 0, pods = 0;
    for (const p of S.pods) {
        if (p.nodeName !== nodeName || p.id === excludePodId || p.status === "Terminating" || p.status === "Succeeded")
            continue;
        const r = depResources(deploymentById(p.depId) || {});
        cpu += r.cpu;
        mem += r.mem;
        gpu += r.gpu;
        pods++;
    }
    return { cpu, mem, gpu, pods };
}
export function nodeUsageInfo(node) {
    const cap = nodeCapacity(node);
    const used = nodeUsed(node.name);
    return {
        used,
        cap,
        cpuPct: cap.cpu ? (used.cpu / cap.cpu) * 100 : 0,
        memPct: cap.mem ? (used.mem / cap.mem) * 100 : 0,
        podPct: cap.pods ? (used.pods / cap.pods) * 100 : 0,
        gpuPct: cap.gpu ? (used.gpu / cap.gpu) * 100 : 0,
    };
}
/** Snapshot of this device's resources, local storage and cluster capacity. */
export function hostResourceReport() {
    const files = volFilesSnapshot();
    const vfs = vfsSnapshot();
    const volBytesTotal = files.reduce((sum, f) => sum + String(f.content ?? "").length, 0);
    const vfsBytesTotal = vfs.reduce((sum, f) => sum + String(f.content ?? "").length, 0);
    const cap = clusterCapacity();
    const ss = S.storageSync || {};
    return {
        format: "lenslite-resource-report",
        version: 1,
        generatedAt: now(),
        device: {
            id: S.device?.id || "",
            name: S.device?.name || "",
            platform: S.device?.platform || "",
        },
        host: JSON.parse(JSON.stringify(S.host || {})),
        storage: {
            quota: Number(S.host?.quota) || 0,
            usage: Number(S.host?.usage) || 0,
            available: Math.max(0, (Number(S.host?.quota) || 0) - (Number(S.host?.usage) || 0)),
            persisted: !!(S.host?.storagePersisted || ss.persisted || (S.host?.nativeStorage?.roots || []).some((root) => root.available && root.persisted)),
            backend: S.host?.storageBackend || "indexeddb",
            opfs: !!S.host?.opfs,
            nativeStorage: S.host?.nativeStorage ? JSON.parse(JSON.stringify(S.host.nativeStorage)) : null,
            volumeFiles: files.length,
            volumeBytes: volBytesTotal,
            terminalFiles: vfs.length,
            terminalBytes: vfsBytesTotal,
            tombstones: Object.keys(ss.tombstones || {}).length,
            sync: {
                enabled: ss.enabled !== false,
                autoSync: ss.autoSync !== false,
                lastSyncAt: Number(ss.lastSyncAt) || 0,
                lastPeerId: ss.lastPeerId || "",
                lastResult: ss.lastResult || "",
                peers: ss.peers && typeof ss.peers === "object" ? JSON.parse(JSON.stringify(ss.peers)) : {},
            },
        },
        cluster: {
            ...cap,
            nodes: S.nodes.map((n) => {
                const u = nodeUsageInfo(n);
                return {
                    name: n.name, status: n.status, os: n.os, arch: n.arch,
                    caption: n.capacity || null, allocatable: n.allocatable || null,
                    used: u.used, percentages: { cpu: u.cpuPct, memory: u.memPct, gpu: u.gpuPct, pods: u.podPct },
                };
            }),
        },
        volumes: S.volumes.map((v) => ({
            ns: v.ns, name: v.name, capacity: v.capacity, storageClass: v.storageClass,
            files: volEntries(v.ns, v.name).length, bytes: volBytes(v.ns, v.name),
        })),
    };
}
export function clusterCapacity() {
    let cpu = 0, mem = 0, gpu = 0, pods = 0;
    let ucpu = 0, umem = 0, ugpu = 0, upods = 0;
    for (const n of S.nodes) {
        const c = nodeCapacity(n);
        const u = nodeUsed(n.name);
        cpu += c.cpu;
        mem += c.mem;
        gpu += c.gpu;
        pods += c.pods;
        ucpu += u.cpu;
        umem += u.mem;
        ugpu += u.gpu;
        upods += u.pods;
    }
    return { cpu, mem, gpu, pods, ucpu, umem, ugpu, upods };
}
export function endpointsFor(svc) {
    const dep = deploymentById(svc.depId) || S.deployments.find((d) => d.ns === svc.ns && d.name === svc.depName);
    if (!dep)
        return [];
    return runningPodsOf(dep)
        .filter((p) => p.port > 0)
        .map((p) => ({ pod: p, port: p.port }));
}
export function usedByDeployment(vol) {
    return S.deployments.filter((d) => d.ns === vol.ns && (d.mounts || []).some((m) => (m.claim || m.name) === vol.name));
}
export function matchesQuery(text) {
    const q = S.query.trim().toLowerCase();
    return !q || String(text).toLowerCase().includes(q);
}
export const namespaceMatches = (obj) => !!S.ui.nsAll || obj.ns === S.ns;
export const visibleDeployments = () => S.deployments.filter((d) => namespaceMatches(d) && matchesQuery(d.name + " " + d.image));
export const visiblePods = () => S.pods.filter((p) => namespaceMatches(p) && matchesQuery(p.name + " " + p.image + " " + (p.nodeName || "")));
export const visibleServices = () => S.services.filter((s) => namespaceMatches(s) && matchesQuery(s.name + " " + s.depName));
export const visibleVolumes = () => S.volumes.filter((v) => namespaceMatches(v) && matchesQuery(v.name + " " + v.storageClass + " " + v.capacity));
export const visibleNodes = () => S.nodes.filter((n) => matchesQuery(n.name + " " + JSON.stringify(n.labels || {})));
export function nodeRoleLabel(node) {
    const roles = node.roles && node.roles.length ? node.roles : ["worker"];
    return roles.join(", ");
}
export function shortMesh() {
    return (S.meshUrl || "").replace(/^https?:\/\//, "").replace(/\/$/, "");
}
export function runningCount() {
    return S.pods.filter((p) => p.status === "Running").length;
}
export const SAMPLE_NAMESPACES = ["default", "dev", "prod"];
export function addNamespace(name) {
    const ns = String(name || "").trim().toLowerCase();
    if (!validName(ns))
        return false;
    if (S.namespaces.includes(ns))
        return false;
    S.namespaces.push(ns);
    return true;
}
