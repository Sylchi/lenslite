import { Show, Switch, Match, onMount, onCleanup, createSignal, createEffect } from "solid-js";
import { S } from "@/lib/store";
import { modal, preview, sidebarOpen, setSidebarOpen, closeModal, closePreview, terminalHeightPct, terminalMinimized, setTerminalMinimized } from "@/lib/ui";
import { bootCluster } from "@/lib/mutations";
import { reconcileNow } from "@/lib/controller";
import { BootScreen, Rail, SidebarInner, Topbar, StatusBar, navigate } from "@/components/Shell";
import { Dialogs } from "@/components/Dialogs";
import { Toasts } from "@/components/Toasts";
import { PreviewDrawer } from "@/components/PreviewDrawer";
import { OverviewView } from "@/views/Overview";
import { DeploymentsView, DeploymentDetailView } from "@/views/Deployments";
import { PodsView } from "@/views/Pods";
import { ServicesView } from "@/views/Services";
import { MeshView } from "@/views/Mesh";
import { VolumesView, VolumeDetailView, StorageClassesView } from "@/views/Volumes";
import { NodesView, NodeDetailView } from "@/views/Nodes";
import { EventsView } from "@/views/Events";
import { TerminalView } from "@/views/Terminal";
import { SettingsView } from "@/views/Settings";
import { GitView } from "@/views/Git";
import { initGit } from "@/lib/git";

function Page(props: { view: string }) {
  return (
    <Switch>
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
      <Match when={props.view === "git"}>
        <GitView />
      </Match>
      <Match when={props.view === "settings"}>
        <SettingsView />
      </Match>
      <Match when={true}>
        <OverviewView />
      </Match>
    </Switch>
  );
}

export function App() {
  const [bootError, setBootError] = createSignal<string | null>(null);
  /* While the terminal is open as a resizable bottom panel, keep the page the
     user came from visible behind it. */
  const [bgView, setBgView] = createSignal(S.view === "terminal" ? "overview" : S.view);
  createEffect(() => {
    if (S.view !== "terminal") setBgView(S.view);
  });

  function onKey(e: KeyboardEvent) {
    const el = document.activeElement as HTMLElement | null;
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
      if (sidebarOpen()) setSidebarOpen(false);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === "j" || e.key === "J")) {
      e.preventDefault();
      e.stopPropagation();
      if (S.view !== "terminal") {
        setTerminalMinimized(false);
        navigate("terminal");
      } else {
        setTerminalMinimized(!terminalMinimized());
      }
      return;
    }
    if (typing) return;
    if (e.key === "/") {
      e.preventDefault();
      const s = document.getElementById("search") as HTMLInputElement | null;
      if (s) {
        s.focus();
        s.select();
      }
    } else if ((e.key === "r" || e.key === "R") && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      reconcileNow();
    }
  }

  onMount(() => {
    window.addEventListener("keydown", onKey, true);
    void initGit();
    void bootCluster().catch((err: any) => {
      const msg = err && err.message ? err.message : String(err);
      setBootError(msg);
    });
  });
  onCleanup(() => window.removeEventListener("keydown", onKey, true));

  return (
    <>
      <Show when={S.booted} fallback={<BootScreen error={bootError()} />}>
        <div class="flex h-dvh w-full overflow-hidden bg-background text-foreground">
          <Rail />
          <aside class="hidden w-[236px] shrink-0 border-r border-border/80 md:flex">
            <SidebarInner />
          </aside>
          <Show when={sidebarOpen()}>
            <div
              class="fixed inset-0 z-40 bg-black/50 md:hidden"
              onClick={(e) => {
                if (e.target === e.currentTarget) setSidebarOpen(false);
              }}
            >
              <aside class="absolute inset-y-0 left-[52px] flex w-[248px] max-w-[calc(100vw-52px)] border-r border-border bg-sidebar shadow-2xl">
                <SidebarInner />
              </aside>
            </div>
          </Show>
          <main class="flex min-w-0 flex-1 flex-col">
            <Topbar />
            <div class="relative min-h-0 flex-1">
              <div class="thin-scroll h-full overflow-y-auto">
                <Page view={bgView()} />
                <div
                  aria-hidden="true"
                  style={{ height: S.view === "terminal" ? terminalHeightPct() + "%" : "0px" }}
                />
              </div>
              <TerminalView active={S.view === "terminal"} />
            </div>
            <StatusBar />
          </main>
          <Dialogs />
          <PreviewDrawer />
        </div>
      </Show>
      <Toasts />
    </>
  );
}

export default App;
