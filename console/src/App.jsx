import { Show, Switch, Match, Suspense, lazy, onMount, onCleanup, createSignal, createEffect } from "solid-js";
import { S } from "@/lib/store";
import { modal, preview, sidebarOpen, setSidebarOpen, closeModal, closePreview, terminalHeightPct, terminalMinimized, setTerminalMinimized, openInvite, initRouter, routeFor, paletteOpen, closePalette, openPalette, } from "@/lib/ui";
import { BootScreen, SidebarInner, Topbar, Rail, MobileTabBar, StatusBar, navigate } from "@/components/Shell";
import { CommandPalette } from "@/components/CommandPalette";
import { ChatHeads } from "@/components/ChatHeads";
import { Toasts } from "@/components/Toasts";
import { activeOverlay } from "@/lib/overlays";
import { initGit } from "@/lib/git";
import { initRealCluster } from "@/lib/real-cluster";
import { initMeshTime } from "@/lib/mesh-time";
import { initMeshExchange } from "@/lib/mesh-exchange";
import { initMarketplace } from "@/lib/marketplace";
import { initCrosschain } from "@/lib/crosschain";
import { completeGoogleContactsRedirect } from "@/lib/google-contacts";
import { completeGoogleGmailRedirect } from "@/lib/google-gmail";
import { readGooglePending } from "@/lib/google-oauth";
import { toast } from "@/lib/toast";
const VisionView = lazy(() => import("@/views/Vision").then((m) => ({ default: m.VisionView })));
const HomeView = lazy(() => import("@/views/Home").then((m) => ({ default: m.HomeView })));
const ChatsView = lazy(() => import("@/views/Chats").then((m) => ({ default: m.ChatsView })));
const ContactsView = lazy(() => import("@/views/Contacts").then((m) => ({ default: m.ContactsView })));
const AppsView = lazy(() => import("@/views/Apps").then((m) => ({ default: m.AppsView })));
const ClusterView = lazy(() => import("@/views/Cluster").then((m) => ({ default: m.ClusterView })));
const InviteDialog = lazy(() => import("@/components/InviteDialog").then((m) => ({ default: m.InviteDialog })));
const OverviewView = lazy(() => import("@/views/Overview").then((m) => ({ default: m.OverviewView })));
const DeploymentsView = lazy(() => import("@/views/Deployments").then((m) => ({ default: m.DeploymentsView })));
const DeploymentDetailView = lazy(() => import("@/views/Deployments").then((m) => ({ default: m.DeploymentDetailView })));
const PodsView = lazy(() => import("@/views/Pods").then((m) => ({ default: m.PodsView })));
const ServicesView = lazy(() => import("@/views/Services").then((m) => ({ default: m.ServicesView })));
const MeshView = lazy(() => import("@/views/Mesh").then((m) => ({ default: m.MeshView })));
const VolumesView = lazy(() => import("@/views/Volumes").then((m) => ({ default: m.VolumesView })));
const VolumeDetailView = lazy(() => import("@/views/Volumes").then((m) => ({ default: m.VolumeDetailView })));
const StorageClassesView = lazy(() => import("@/views/Volumes").then((m) => ({ default: m.StorageClassesView })));
const NodesView = lazy(() => import("@/views/Nodes").then((m) => ({ default: m.NodesView })));
const NodeDetailView = lazy(() => import("@/views/Nodes").then((m) => ({ default: m.NodeDetailView })));
const EventsView = lazy(() => import("@/views/Events").then((m) => ({ default: m.EventsView })));
const DevicesView = lazy(() => import("@/views/Devices").then((m) => ({ default: m.DevicesView })));
const AccessView = lazy(() => import("@/views/Access").then((m) => ({ default: m.AccessView })));
const StudioView = lazy(() => import("@/views/Studio").then((m) => ({ default: m.StudioView })));
const WalletView = lazy(() => import("@/views/Wallet").then((m) => ({ default: m.WalletView })));
const ExchangeView = lazy(() => import("@/views/Exchange").then((m) => ({ default: m.ExchangeView })));
const GitView = lazy(() => import("@/views/Git").then((m) => ({ default: m.GitView })));
const SettingsView = lazy(() => import("@/views/Settings").then((m) => ({ default: m.SettingsView })));
const TerminalView = lazy(() => import("@/views/Terminal").then((m) => ({ default: m.TerminalView })));
const Dialogs = lazy(() => import("@/components/Dialogs").then((m) => ({ default: m.Dialogs })));
const PreviewDrawer = lazy(() => import("@/components/PreviewDrawer").then((m) => ({ default: m.PreviewDrawer })));
const ShellOverlays = lazy(() => import("@/components/ShellOverlays").then((m) => ({ default: m.ShellOverlays })));
function RouteFallback() {
    return (<div class="mx-auto w-full max-w-[1400px] px-4 py-5 lg:px-6" aria-busy="true">
      <div class="h-7 w-56 animate-pulse rounded-md bg-secondary/70"/>
      <div class="mt-2 h-3.5 w-80 max-w-full animate-pulse rounded bg-secondary/50"/>
      <div class="mt-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[0, 1, 2, 3].map(() => (<div class="h-24 animate-pulse rounded-xl border border-border bg-card"/>))}
      </div>
      <div class="mt-4 h-64 animate-pulse rounded-xl border border-border bg-card"/>
    </div>);
}
function Page(props) {
    return (<Suspense fallback={<RouteFallback />}>
      <Switch>
        <Match when={props.view === "home" || props.view === "overview-home" || props.view === "vision"}>
          <VisionView />
        </Match>
        <Match when={props.view === "dashboard"}>
          <HomeView />
        </Match>
        <Match when={props.view === "chats"}>
          <ChatsView />
        </Match>
        <Match when={props.view === "contacts"}>
          <ContactsView />
        </Match>
        <Match when={props.view === "apps"}>
          <AppsView />
        </Match>
        <Match when={props.view === "cluster"}>
          <ClusterView />
        </Match>
        <Match when={props.view === "overview"}>
          <OverviewView />
        </Match>
        <Match when={props.view === "deployments"}>
          <DeploymentsView />
        </Match>
        <Match when={props.view === "deployment"}>
          <DeploymentDetailView />
        </Match>
        <Match when={props.view === "pods"}>
          <PodsView />
        </Match>
        <Match when={props.view === "services"}>
          <ServicesView />
        </Match>
        <Match when={props.view === "network"}>
          <MeshView />
        </Match>
        <Match when={props.view === "volumes"}>
          <VolumesView />
        </Match>
        <Match when={props.view === "volume"}>
          <VolumeDetailView />
        </Match>
        <Match when={props.view === "storageclasses"}>
          <StorageClassesView />
        </Match>
        <Match when={props.view === "nodes"}>
          <NodesView />
        </Match>
        <Match when={props.view === "node"}>
          <NodeDetailView />
        </Match>
        <Match when={props.view === "events"}>
          <EventsView />
        </Match>
        <Match when={props.view === "devices"}>
          <DevicesView />
        </Match>
        <Match when={props.view === "access"}>
          <AccessView />
        </Match>
        <Match when={props.view === "studio"}>
          <StudioView />
        </Match>
        <Match when={props.view === "wallet"}>
          <WalletView />
        </Match>
        <Match when={props.view === "exchange"}>
          <ExchangeView />
        </Match>
        <Match when={props.view === "git"}>
          <GitView />
        </Match>
        <Match when={props.view === "settings"}>
          <SettingsView />
        </Match>
        <Match when={true}>
          <VisionView />
        </Match>
      </Switch>
    </Suspense>);
}
const VIEW_TITLES = {
    dashboard: "Home",
    vision: "Vision",
    chats: "Chats",
    contacts: "Contacts",
    apps: "Apps",
    devices: "Devices",
    studio: "Studio",
    wallet: "Wallet",
    exchange: "Exchange",
    cluster: "Cluster",
    overview: "Cluster overview",
    deployments: "Deployments",
    deployment: "Deployment",
    pods: "Pods",
    services: "Services",
    network: "Mesh & Tor",
    volumes: "Volumes",
    volume: "Volume",
    storageclasses: "StorageClasses",
    nodes: "Nodes",
    node: "Node",
    events: "Events",
    access: "Access & RBAC",
    git: "Git state",
    terminal: "Terminal",
    settings: "Settings",
};
export function App() {
    const [bootError, setBootError] = createSignal(null);
    /* While the terminal is open as a resizable bottom panel, keep the page the
       user came from visible behind it. */
    const [bgView, setBgView] = createSignal(S.view === "terminal" ? "overview" : S.view);
    const [terminalMounted, setTerminalMounted] = createSignal(S.view === "terminal");
    createEffect(() => {
        if (S.view !== "terminal")
            setBgView(S.view);
        else if (!terminalMounted())
            setTerminalMounted(true);
    });
    createEffect(() => {
        if (typeof document === "undefined")
            return;
        const base = VIEW_TITLES[S.view] || "Vision";
        document.title = base + " · Vision";
    });
    /* Keep the address bar in sync when a view is opened through a direct
       state change (deletes, notifications) without adding spurious history
       entries. Explicit navigation calls syncLocation("push") synchronously,
       so deferring this lets that push win and only corrects leftovers. */
    createEffect(() => {
        if (typeof window === "undefined" || !window.history)
            return;
        const view = S.view;
        const detailId = S.detailId;
        queueMicrotask(() => {
            if (S.view !== view || S.detailId !== detailId)
                return;
            const path = routeFor(view);
            if (location.pathname === path)
                return;
            try {
                window.history.replaceState({ view }, "", path + location.search + location.hash);
            }
            catch {
                /* ignore embedded/historyless environments */
            }
        });
    });
    function onKey(e) {
        if (activeOverlay())
            return;
        if (paletteOpen()) {
            if (e.key === "Escape") {
                e.preventDefault();
                closePalette();
            }
            return;
        }
        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === "k" || e.key === "K")) {
            e.preventDefault();
            openPalette();
            return;
        }
        const el = document.activeElement;
        const typing = !!el && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable);
        if (e.key === "Escape") {
            if (modal()) {
                closeModal();
                return;
            }
            if (preview()) {
                closePreview();
                return;
            }
            if (sidebarOpen())
                setSidebarOpen(false);
            return;
        }
        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === "j" || e.key === "J")) {
            e.preventDefault();
            e.stopPropagation();
            if (S.view !== "terminal") {
                setTerminalMinimized(false);
                navigate("terminal");
            }
            else {
                setTerminalMinimized(!terminalMinimized());
            }
            return;
        }
        if (typing)
            return;
        if (e.key === "/") {
            e.preventDefault();
            openPalette();
        }
        else if ((e.key === "r" || e.key === "R") && !e.metaKey && !e.ctrlKey && !e.altKey) {
            e.preventDefault();
            void import("@/lib/controller").then((m) => m.reconcileNow());
        }
    }
    const disposeRouter = initRouter();
    onMount(() => {
        window.addEventListener("keydown", onKey, true);
        const applyHashJoin = () => {
            const m = /[#&]join=([^&]+)/.exec(location.hash || "");
            if (!m)
                return;
            let code = "";
            try { code = decodeURIComponent(m[1]); } catch { code = m[1]; }
            if (!code)
                return;
            openInvite("join", code);
            try { history.replaceState(null, "", location.pathname + location.search); } catch { /* ignore */ }
        };
        applyHashJoin();
        window.addEventListener("hashchange", applyHashJoin);
        window.addEventListener("lenslite-join", applyHashJoin);
        void initGit();
        initMeshTime();
        initMeshExchange();
        void initMarketplace();
        void initCrosschain();
        const finishGoogleContacts = () => completeGoogleContactsRedirect()
            .then((result) => {
            if (!result)
                return;
            toast("Imported " + result.imported + " contact" + (result.imported === 1 ? "" : "s") + " from Google Contacts" + (result.truncated ? " (first " + result.fetched + ")" : ""), "ok");
            navigate("contacts");
        })
            .catch((err) => {
            toast("Google Contacts import failed: " + (err && err.message ? err.message : String(err)), "err");
            navigate("contacts");
        });
        const finishGoogleGmail = () => completeGoogleGmailRedirect()
            .then((result) => {
            if (!result)
                return;
            toast("Pulled " + result.imported + " email" + (result.imported === 1 ? "" : "s") + " from Gmail" + (result.truncated ? " (first " + result.fetched + ")" : ""), "ok");
            navigate("exchange");
        })
            .catch((err) => {
            toast("Gmail pull failed: " + (err && err.message ? err.message : String(err)), "err");
            navigate("exchange");
        });
        const pendingGoogleOAuth = readGooglePending();
        if (pendingGoogleOAuth && pendingGoogleOAuth.kind === "gmail")
            void finishGoogleGmail();
        else
            void finishGoogleContacts();
        void import("@/lib/mutations")
            .then((m) => m.bootCluster())
            .then(() => initRealCluster())
            .catch((err) => {
            const msg = err && err.message ? err.message : String(err);
            setBootError(msg);
        });
    });
    onCleanup(() => {
        window.removeEventListener("keydown", onKey, true);
        disposeRouter();
    });
    return (<>
      <Show when={S.booted} fallback={<BootScreen error={bootError()}/>}>
        <div class="relative flex h-dvh w-full overflow-hidden bg-background text-foreground">
          <a href="#main-content" class="skip-link">Skip to content</a>
          <Rail />
          <div class="relative flex min-w-0 flex-1 flex-col">
            <main class="relative min-h-0 flex-1">
              <div id="main-content" tabindex="-1" class={"thin-scroll workspace-scroll h-full overflow-y-auto outline-none" + (bgView() === "home" || bgView() === "overview-home" || bgView() === "vision" ? " is-vision" : "")}>
                <Page view={bgView()}/>
                <div aria-hidden="true" style={{ height: S.view === "terminal" ? terminalHeightPct() + "%" : "0px" }}/>
              </div>
              <Show when={terminalMounted()}>
                <Suspense fallback={null}>
                  <TerminalView active={S.view === "terminal"}/>
                </Suspense>
              </Show>
              <Topbar />
            </main>
            <MobileTabBar />
            <StatusBar />
          </div>
          <Show when={sidebarOpen()}>
            <div class="fixed inset-0 z-[70] flex items-end bg-black/55 justify-center backdrop-blur-[6px] md:items-center md:justify-start md:p-3" onClick={(e) => {
            if (e.target === e.currentTarget)
                setSidebarOpen(false);
        }}>
              <aside role="dialog" aria-modal="true" aria-label="Navigation and options" class="vision-drawer mobile-sheet mobile-sheet-panel relative flex h-[min(84dvh,760px)] w-full flex-col overflow-hidden rounded-t-[28px] border border-white/10 bg-[#0a1018]/90 shadow-[0_-28px_80px_rgba(0,0,0,0.72)] backdrop-blur-2xl md:h-[calc(100dvh-24px)] md:w-[336px] md:rounded-[32px] md:shadow-[0_28px_90px_rgba(0,0,0,0.72)]">
                <div class="pointer-events-none absolute top-2 left-1/2 z-10 h-1 w-10 -translate-x-1/2 rounded-full bg-white/15 md:hidden"/>
                <div class="pointer-events-none absolute inset-x-8 top-0 h-px bg-gradient-to-r from-transparent via-cyan-200/25 to-transparent"/>
                <SidebarInner onClose={() => setSidebarOpen(false)} />
              </aside>
            </div>
          </Show>
          <Show when={modal()}>
            <Suspense fallback={null}>
              <Dialogs />
            </Suspense>
          </Show>
          <Show when={preview()}>
            <Suspense fallback={null}>
              <PreviewDrawer />
            </Suspense>
          </Show>
          <ChatHeads />
        </div>
      </Show>
      <Suspense fallback={null}>
        <ShellOverlays />
      </Suspense>
      <Suspense fallback={null}>
        <InviteDialog />
      </Suspense>
      <CommandPalette open={paletteOpen()}/>
      <Toasts />
    </>);
}
export default App;
