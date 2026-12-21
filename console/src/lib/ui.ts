import { createSignal } from "solid-js";
import { S, podById, deploymentById, save } from "./store";
import { removePod } from "./controller";

export const [modal, setModal] = createSignal<any>(null);
export const [preview, setPreview] = createSignal<any>(null);
export const [sidebarOpen, setSidebarOpen] = createSignal(false);

/* Docked terminal panel state lives in the persisted cluster state (S.ui.terminal). */
export const terminalHeightPct = () => S.ui.terminal.heightPct;
export const terminalMinimized = () => S.ui.terminal.minimized;
export const terminalTab = () => (S.ui.terminal.tab === "logs" ? "logs" : "shell");
export const terminalLogPod = () => S.ui.terminal.logPod;
export function setTerminalHeightPct(v: number, persist = false) {
  const p = Math.max(22, Math.min(100, Math.round(v * 10) / 10));
  S.ui.terminal.heightPct = p;
  if (persist) save();
}
export function setTerminalMinimized(v: boolean) {
  S.ui.terminal.minimized = !!v;
  save();
}
export function setTerminalTab(tab: string) {
  S.ui.terminal.tab = tab === "logs" ? "logs" : "shell";
  save();
}
export function setTerminalLogPod(id: string | null) {
  S.ui.terminal.logPod = id;
  save();
}

export function openModal(type: string, extra: any = {}) {
  setModal({ type, ...extra });
}
export function closeModal() {
  setModal(null);
}
export function confirmAction(opts: any) {
  setModal({ type: "confirm", danger: true, confirmLabel: "Delete", ...opts });
}
export function closePreview() {
  setPreview(null);
}
export function openPreview(kind: "pod" | "service", id: string) {
  setPreview({ kind, id, rev: 0 });
  setSidebarOpen(false);
}

export function go(view: string) {
  S.view = view;
  S.detailId = null;
  S.tab = "overview";
  S.query = "";
  S.ui.terminal.open = view === "terminal";
  closePreview();
  setSidebarOpen(false);
  save();
}

export function openDeployment(id: string) {
  S.view = "deployment";
  S.ui.terminal.open = false;
  S.detailId = id;
  S.tab = "overview";
  S.ui.logPod = null;
  S.ui.yamlTarget = null;
  S.ui.yamlDraft = null;
  setSidebarOpen(false);
  save();
}

export function openTab(tab: string) {
  S.tab = tab;
  if (tab === "logs") {
    const dep = deploymentById(S.detailId);
    const pods = dep ? S.pods.filter((p) => p.depId === dep.id && p.status !== "Terminating") : [];
    if (pods.length && !pods.some((p) => p.id === S.ui.logPod)) S.ui.logPod = pods[0].id;
  }
  if (tab === "yaml") S.ui.yamlTarget = null;
}

export function logPod(id: string) {
  const p = podById(id);
  if (!p) return;
  S.ui.logPod = id;
  if (S.view !== "deployment") { S.detailId = p.depId; S.view = "deployment"; }
  S.tab = "logs";
  setSidebarOpen(false);
}

export function openNode(id: string) {
  S.view = "node";
  S.ui.terminal.open = false;
  S.detailId = id;
  S.tab = "overview";
  setSidebarOpen(false);
  save();
}
export function revealNode(id: string) {
  closePreview();
  openNode(id);
}
export function openNodeByName(name: string) {
  const n = S.nodes.find((x) => x.name === name);
  if (n) openNode(n.id);
}
export function openVolume(id: string) {
  S.view = "volume";
  S.ui.terminal.open = false;
  S.detailId = id;
  S.ui.volumeDir = "/";
  S.ui.volumeFile = null;
  S.ui.volumeDraft = null;
  setSidebarOpen(false);
  save();
}
export function openVolumeByName(ns: string, name: string) {
  const v = S.volumes.find((x) => x.ns === ns && x.name === name);
  if (v) openVolume(v.id);
}

export function setNamespace(ns: string) {
  S.ns = ns;
  S.detailId = null;
  S.view = "overview";
  S.ui.terminal.open = false;
  S.tab = "overview";
  setSidebarOpen(false);
  save();
}

export function askDeletePod(id: string) {
  const p = podById(id);
  if (!p) return;
  confirmAction({
    title: "Delete pod", sub: p.name,
    body: "The controller will notice the replica count is short and create a replacement immediately.",
    confirmLabel: "Delete pod",
    onConfirm: () => { const pod = podById(id); if (pod) void removePod(pod, "Pod deleted"); },
  });
}

export { S };
