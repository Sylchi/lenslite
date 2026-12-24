import { createSignal } from "solid-js";
import { S, podById, deploymentById, save } from "./store";
import { removePod } from "./controller";
export const [modal, setModal] = createSignal(null);
export const [preview, setPreview] = createSignal(null);
export const [sidebarOpen, setSidebarOpen] = createSignal(false);
export const [paletteOpen, setPaletteOpen] = createSignal(false);
export function openPalette() {
    setPaletteOpen(true);
}
export function closePalette() {
    setPaletteOpen(false);
}
/* Shell-level invite flow: { tab: "invite" | "join", code?: string } or null. */
export const [inviteDialog, setInviteDialog] = createSignal(null);
export function openInvite(tab = "invite", code = "") {
    setInviteDialog({ tab, code });
}
export function closeInvite() {
    setInviteDialog(null);
}
let chatOpenRequested = false;
export function openChat(chatId = null) {
    S.ui.activeChatId = chatId;
    chatOpenRequested = true;
    go("chats");
}
export function takeChatOpenRequest() {
    const requested = chatOpenRequested;
    chatOpenRequested = false;
    return requested;
}
export function openContact(contactId = null) {
    S.ui.activeContactId = contactId;
    go("contacts");
}
export function openPodsForNamespace(ns) {
    if (ns && !(S.namespaces || []).includes(ns))
        S.namespaces = [...(S.namespaces || []), ns];
    S.ui.nsAll = false;
    if (ns)
        S.ns = ns;
    go("pods");
}
/* Docked terminal panel state lives in the persisted cluster state (S.ui.terminal).
 * Terminal is the shell's single debugging/data layer: shell, all log streams,
 * the event stream and dense cluster tables live here behind one dock. */
export const TERMINAL_TABS = ["shell", "logs", "events", "data"];
export const TERMINAL_LOG_SOURCES = ["pod", "device", "signal", "boot"];
export const TERMINAL_DATA_VIEWS = ["pods", "deployments", "services", "volumes", "nodes", "devices", "storage"];
export const terminalHeightPct = () => S.ui.terminal.heightPct;
export const terminalMinimized = () => S.ui.terminal.minimized;
export const terminalTab = () => (TERMINAL_TABS.includes(S.ui.terminal.tab) ? S.ui.terminal.tab : "shell");
export const terminalLogPod = () => S.ui.terminal.logPod;
export const terminalLogSource = () => (TERMINAL_LOG_SOURCES.includes(S.ui.terminal.logSource) ? S.ui.terminal.logSource : "pod");
export const terminalDataView = () => (TERMINAL_DATA_VIEWS.includes(S.ui.terminal.dataView) ? S.ui.terminal.dataView : "pods");
export function setTerminalHeightPct(v, persist = false) {
    const p = Math.max(22, Math.min(100, Math.round(v * 10) / 10));
    S.ui.terminal.heightPct = p;
    if (persist)
        save();
}
export function setTerminalMinimized(v) {
    S.ui.terminal.minimized = !!v;
    save();
}
export function setTerminalTab(tab) {
    S.ui.terminal.tab = TERMINAL_TABS.includes(tab) ? tab : "shell";
    save();
}
export function setTerminalLogPod(id) {
    S.ui.terminal.logPod = id;
    save();
}
export function setTerminalLogSource(source) {
    S.ui.terminal.logSource = TERMINAL_LOG_SOURCES.includes(source) ? source : "pod";
    save();
}
export function setTerminalDataView(view) {
    S.ui.terminal.dataView = TERMINAL_DATA_VIEWS.includes(view) ? view : "pods";
    save();
}
export function openTerminal(tab = "shell", opts = {}) {
    S.ui.terminal.minimized = false;
    S.ui.terminal.tab = TERMINAL_TABS.includes(tab) ? tab : "shell";
    if (opts.source && TERMINAL_LOG_SOURCES.includes(opts.source))
        S.ui.terminal.logSource = opts.source;
    if (opts.dataView && TERMINAL_DATA_VIEWS.includes(opts.dataView))
        S.ui.terminal.dataView = opts.dataView;
    if (opts.logPod)
        S.ui.terminal.logPod = opts.logPod;
    go("terminal");
}
export function openModal(type, extra = {}) {
    setModal({ type, ...extra });
}
export function closeModal() {
    setModal(null);
}
export function confirmAction(opts) {
    setModal({ type: "confirm", danger: true, confirmLabel: "Delete", ...opts });
}
export function closePreview() {
    setPreview(null);
}
export function openPreview(kind, id) {
    setPreview({ kind, id, rev: 0 });
    setSidebarOpen(false);
}
/* ============================================================
   URL routing (History API)
   ============================================================ */
const ROUTE_PATHS = {
    dashboard: "/",
    vision: "/vision",
    chats: "/chats",
    contacts: "/contacts",
    apps: "/apps",
    devices: "/devices",
    studio: "/studio",
    wallet: "/wallet",
    exchange: "/exchange",
    cluster: "/cluster",
    overview: "/cluster/overview",
    deployments: "/cluster/deployments",
    pods: "/cluster/pods",
    services: "/cluster/services",
    network: "/cluster/mesh",
    volumes: "/cluster/volumes",
    storageclasses: "/cluster/storage-classes",
    nodes: "/cluster/nodes",
    events: "/cluster/events",
    access: "/cluster/access",
    git: "/cluster/git",
    terminal: "/cluster/terminal",
    settings: "/settings",
};
const PATH_ROUTES = Object.fromEntries(Object.entries(ROUTE_PATHS).map(([view, path]) => [path, view]));
PATH_ROUTES["/home"] = "vision";
PATH_ROUTES["/cluster/network"] = "network";
PATH_ROUTES["/cluster/storageclasses"] = "storageclasses";
/** Base path the console is served under (e.g. "/lenslite/" on GitHub Pages). */
export function appBasePath() {
    let base = "/";
    try {
        base = (import.meta.env && import.meta.env.BASE_URL) || "/";
    }
    catch { /* non-Vite contexts default to root */ }
    if (!String(base).startsWith("/"))
        base = "/" + String(base);
    return String(base).replace(/\/*$/, "/");
}
/** Strip the configured deployment base from a pathname before matching routes. */
export function stripBasePath(pathname, base = appBasePath()) {
    const raw = String(pathname || "/");
    const prefix = String(base || "/").replace(/\/+$/, "");
    if (!prefix || prefix === "/")
        return raw || "/";
    if (raw === prefix)
        return "/";
    if (raw.startsWith(prefix + "/"))
        return raw.slice(prefix.length) || "/";
    return raw || "/";
}
function withBasePath(routePath) {
    const base = appBasePath();
    const path = String(routePath || "/");
    if (base === "/")
        return path;
    return path === "/" ? base : base.replace(/\/+$/, "") + path;
}
export function routeFor(view) {
    if (view === "home")
        view = "vision";
    if (view === "deployment")
        return withBasePath("/cluster/deployments/" + encodeURIComponent(S.detailId || ""));
    if (view === "node")
        return withBasePath("/cluster/nodes/" + encodeURIComponent(S.detailId || ""));
    if (view === "volume")
        return withBasePath("/cluster/volumes/" + encodeURIComponent(S.detailId || ""));
    return withBasePath(ROUTE_PATHS[view] || "/");
}
export function parseRoute(pathname) {
    const parts = stripBasePath(pathname).split("/").filter(Boolean).map((p) => {
        try {
            return decodeURIComponent(p);
        }
        catch {
            return p;
        }
    });
    if (!parts.length)
        return { view: "dashboard", detailId: null };
    if (parts[0] === "cluster") {
        const section = parts[1] || "";
        if (section === "deployments" && parts[2])
            return { view: "deployment", detailId: parts[2] };
        if (section === "nodes" && parts[2])
            return { view: "node", detailId: parts[2] };
        if (section === "volumes" && parts[2])
            return { view: "volume", detailId: parts[2] };
        return { view: PATH_ROUTES["/cluster/" + section] || "cluster", detailId: null };
    }
    const view = PATH_ROUTES["/" + parts[0]] || "dashboard";
    return { view, detailId: null };
}
export function syncLocation(mode = "push") {
    if (typeof window === "undefined" || !window.history)
        return;
    const path = routeFor(S.view);
    if (location.pathname === path)
        return;
    try {
        window.history[mode === "replace" ? "replaceState" : "pushState"]({ view: S.view }, "", path);
    }
    catch {
        /* history is unavailable in embedded previews */
    }
}
export function applyRoute(pathname) {
    const route = parseRoute(pathname);
    S.view = route.view;
    S.detailId = route.detailId || null;
    S.tab = "overview";
    S.query = "";
    S.ui.terminal.open = route.view === "terminal";
    closePreview();
    setSidebarOpen(false);
}
export function initRouter() {
    if (typeof window === "undefined")
        return () => { };
    applyRoute(location.pathname);
    const onPop = () => applyRoute(location.pathname);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
}
export function go(view) {
    S.view = view;
    S.detailId = null;
    S.tab = "overview";
    S.query = "";
    S.ui.terminal.open = view === "terminal";
    closePreview();
    setSidebarOpen(false);
    save();
    syncLocation("push");
}
export function openDeployment(id) {
    S.view = "deployment";
    S.ui.terminal.open = false;
    S.detailId = id;
    S.tab = "overview";
    S.ui.logPod = null;
    S.ui.yamlTarget = null;
    S.ui.yamlDraft = null;
    setSidebarOpen(false);
    save();
    syncLocation("push");
}
export function openTab(tab) {
    S.tab = tab;
    if (tab === "logs") {
        const dep = deploymentById(S.detailId);
        const pods = dep ? S.pods.filter((p) => p.depId === dep.id && p.status !== "Terminating") : [];
        if (pods.length && !pods.some((p) => p.id === S.ui.logPod))
            S.ui.logPod = pods[0].id;
    }
    if (tab === "yaml")
        S.ui.yamlTarget = null;
}
export function logPod(id) {
    const p = podById(id);
    if (!p)
        return;
    S.ui.logPod = id;
    if (S.clusterSource === "real" && p.status !== "Terminating")
        void import("./real-cluster").then((m) => m.loadRealPodLogs(id));
    if (S.view !== "deployment") {
        S.detailId = p.depId;
        S.view = "deployment";
        syncLocation("push");
    }
    S.tab = "logs";
    setSidebarOpen(false);
}
export function openNode(id) {
    S.view = "node";
    S.ui.terminal.open = false;
    S.detailId = id;
    S.tab = "overview";
    setSidebarOpen(false);
    save();
    syncLocation("push");
}
export function revealNode(id) {
    closePreview();
    openNode(id);
}
export function openNodeByName(name) {
    const n = S.nodes.find((x) => x.name === name);
    if (n)
        openNode(n.id);
}
export function openVolume(id) {
    S.view = "volume";
    S.ui.terminal.open = false;
    S.detailId = id;
    S.ui.volumeDir = "/";
    S.ui.volumeFile = null;
    S.ui.volumeDraft = null;
    setSidebarOpen(false);
    save();
    syncLocation("push");
}
export function openVolumeByName(ns, name) {
    const v = S.volumes.find((x) => x.ns === ns && x.name === name);
    if (v)
        openVolume(v.id);
}
export function setNamespace(ns) {
    if (ns === "*") {
        S.ui.nsAll = true;
    }
    else {
        S.ui.nsAll = false;
        S.ns = ns;
    }
    S.detailId = null;
    S.tab = "overview";
    S.ui.terminal.open = false;
    setSidebarOpen(false);
    save();
}
export function askDeletePod(id) {
    const p = podById(id);
    if (!p)
        return;
    confirmAction({
        title: "Delete pod", sub: p.name,
        body: "The controller will notice the replica count is short and create a replacement immediately.",
        confirmLabel: "Delete pod",
        onConfirm: () => { const pod = podById(id); if (pod)
            void removePod(pod, "Pod deleted"); },
    });
}
export { S };
