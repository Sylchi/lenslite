import { For, Show, createEffect, createMemo, createSignal, on } from "solid-js";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Kbd } from "@/components/common";
import { S, visibleDeployments, visiblePods, visibleServices, visibleVolumes, visibleNodes } from "@/lib/store";
import { allContacts } from "@/lib/contacts";
import { chatTitle, messagePreview, lastMessageFor } from "@/lib/chat";
import {
    go, openChat, openContact, openDeployment, openModal, openInvite,
    openNode, openPreview, openTerminal, openVolume, closePalette,
} from "@/lib/ui";
import { toast } from "@/lib/toast";
import {
    Search, LayoutDashboard, Eye, MessageSquare, Users, AppWindow, Smartphone, Hammer,
    Wallet, LayoutGrid, Settings, Layers, Box, Network, Route, Database, HardDrive,
    Server, Activity, ShieldCheck, GitBranch, Terminal, Play, FileCode2, QrCode,
    RefreshCw, Zap, Plus, CornerDownLeft, ArrowLeftRight,
} from "lucide-solid";

function goAction(view) {
    return () => go(view);
}
function reconcileNow() {
    void import("@/lib/controller").then((m) => m.reconcileNow());
}
function deploySample() {
    void import("@/lib/mutations").then((m) => m.deploySample());
}

export function CommandPalette(props) {
    const [query, setQuery] = createSignal("");
    const [index, setIndex] = createSignal(0);
    let inputEl;

    const pageItems = () => [
        { id: "page-home", label: "Home", hint: "Operational dashboard", icon: LayoutDashboard, run: goAction("dashboard"), keywords: "dashboard overview" },
        { id: "page-vision", label: "Vision canvas", hint: "Globe, graph and orbital timeline", icon: Eye, run: goAction("vision"), keywords: "globe graph canvas map timeline" },
        { id: "page-chats", label: "Chats", hint: "Conversations and encrypted messages", icon: MessageSquare, run: goAction("chats"), keywords: "messages chat" },
        { id: "page-contacts", label: "Contacts", hint: "Address book and mesh peers", icon: Users, run: goAction("contacts"), keywords: "people address book" },
        { id: "page-apps", label: "Apps", hint: "Signed WASI apps and packages", icon: AppWindow, run: goAction("apps"), keywords: "packages applications" },
        { id: "page-devices", label: "Devices", hint: "Trusted devices, fingerprint and approvals", icon: Smartphone, run: goAction("devices"), keywords: "fingerprint biometrics" },
        { id: "page-studio", label: "Studio", hint: "Write, compile, sign and publish WASI", icon: Hammer, run: goAction("studio"), keywords: "code editor compiler build" },
        { id: "page-wallet", label: "Wallet", hint: "MESH balance and transactions", icon: Wallet, run: goAction("wallet"), keywords: "balance usdc mesh" },
        { id: "page-exchange", label: "Exchange", hint: "Peer-to-peer resource token exchange and local chain", icon: ArrowLeftRight, run: goAction("exchange"), keywords: "swap trade tokens resource cpu gpu storage chain offer" },
        { id: "page-cluster", label: "Cluster & tools", hint: "Cluster overview and tool surfaces", icon: LayoutGrid, run: goAction("cluster"), keywords: "kubernetes k8s" },
        { id: "page-deployments", label: "Deployments", hint: "Manage workloads and replicas", icon: Layers, run: goAction("deployments"), keywords: "workloads deployments" },
        { id: "page-pods", label: "Pods", hint: "Inspect pods, logs and terminals", icon: Box, run: goAction("pods"), keywords: "containers" },
        { id: "page-services", label: "Services", hint: "ClusterIP routing and endpoints", icon: Network, run: goAction("services"), keywords: "network endpoints" },
        { id: "page-mesh", label: "Mesh & Tor", hint: "Gateway connection and service mesh", icon: Route, run: goAction("network"), keywords: "tor gateway onion" },
        { id: "page-nodes", label: "Nodes", hint: "Host capacity, labels and scheduling", icon: Server, run: goAction("nodes"), keywords: "machines host" },
        { id: "page-volumes", label: "Volumes", hint: "Persistent volume claims", icon: Database, run: goAction("volumes"), keywords: "storage pvc" },
        { id: "page-storage-classes", label: "StorageClasses", hint: "Volume provisioners and policies", icon: HardDrive, run: goAction("storageclasses"), keywords: "storage class" },
        { id: "page-events", label: "Events", hint: "Cluster activity and warnings", icon: Activity, run: goAction("events"), keywords: "logs warnings" },
        { id: "page-access", label: "Access & RBAC", hint: "ServiceAccounts, roles and secrets", icon: ShieldCheck, run: goAction("access"), keywords: "security permissions" },
        { id: "page-git", label: "Git state", hint: "Snapshot export and repository mirror", icon: GitBranch, run: goAction("git"), keywords: "repository commit" },
        { id: "page-terminal", label: "Terminal", hint: "kubectl and node shell", icon: Terminal, run: () => openTerminal("shell"), keywords: "shell console logs" },
        { id: "page-settings", label: "Settings", hint: "Updates, storage sync and diagnostics", icon: Settings, run: goAction("settings"), keywords: "preferences configuration updater" },
    ];

    const actionItems = () => [
        { id: "action-deploy", label: "Create deployment", hint: "Run a new workload", icon: Play, run: () => openModal("deploy"), keywords: "new deploy workload" },
        { id: "action-service", label: "Create service", hint: "Expose a deployment", icon: Network, run: () => openModal("service"), keywords: "new expose" },
        { id: "action-yaml", label: "Apply YAML", hint: "Paste a manifest", icon: FileCode2, run: () => openModal("yaml"), keywords: "manifest kubectl apply" },
        { id: "action-volume", label: "Create persistent volume claim", hint: "Add storage", icon: Database, run: () => openModal("volume"), keywords: "pvc volume storage" },
        { id: "action-node", label: "Add node", hint: "Add capacity to the cluster", icon: Server, run: () => openModal("node"), keywords: "new machine host" },
        { id: "action-invite", label: "Invite a device", hint: "QR, NFC or join link", icon: QrCode, run: () => openInvite("invite"), keywords: "pair join share" },
        { id: "action-reconcile", label: "Reconcile now", hint: "Run the local controller", icon: RefreshCw, run: reconcileNow, keywords: "sync refresh controller" },
        { id: "action-sample", label: "Deploy sample stack", hint: "Add web + api + volume", icon: Zap, run: deploySample, keywords: "demo starter" },
        { id: "action-chat", label: "New chat", hint: "Start a conversation", icon: Plus, run: () => go("chats"), keywords: "message compose new" },
        { id: "action-studio", label: "Build in Studio", hint: "Assemble a WASI workspace image", icon: Hammer, run: () => go("studio"), keywords: "wasm sign publish" },
    ];

    const resourceGroups = () => [
        {
            title: "Deployments",
            items: visibleDeployments().slice(0, 8).map((d) => ({
                id: "dep-" + d.id, label: d.name, hint: (d.ns || "default") + " · deployment · " + (d.replicas || 0) + " replica" + (d.replicas === 1 ? "" : "s"),
                icon: Layers, keywords: d.ns + " " + d.image, run: () => openDeployment(d.id),
            })),
        },
        {
            title: "Pods",
            items: visiblePods().slice(0, 8).map((p) => ({
                id: "pod-" + p.id, label: p.name, hint: (p.ns || "default") + " · pod · " + (p.status || "Unknown"),
                icon: Box, keywords: (p.ns || "") + " " + (p.image || "") + " " + (p.nodeName || ""), run: () => openPreview("pod", p.id),
            })),
        },
        {
            title: "Services",
            items: visibleServices().slice(0, 8).map((s) => ({
                id: "svc-" + s.id, label: s.name, hint: (s.ns || "default") + " · service · " + (s.clusterIP || "ClusterIP") + ":" + (s.port || ""),
                icon: Network, keywords: (s.ns || "") + " " + (s.depName || ""), run: () => openPreview("service", s.id),
            })),
        },
        {
            title: "Nodes",
            items: visibleNodes().slice(0, 8).map((n) => ({
                id: "node-" + n.id, label: n.name, hint: (n.roles || []).join(", ") + " · " + (n.status || "Unknown"),
                icon: Server, keywords: JSON.stringify(n.labels || {}), run: () => openNode(n.id),
            })),
        },
        {
            title: "Volumes",
            items: visibleVolumes().slice(0, 8).map((v) => ({
                id: "vol-" + v.id, label: v.name, hint: (v.ns || "default") + " · volume · " + (v.capacity || ""),
                icon: Database, keywords: (v.ns || "") + " " + (v.storageClass || ""), run: () => openVolume(v.id),
            })),
        },
        {
            title: "Chats",
            items: (S.chats || []).slice(0, 8).map((c) => {
                const last = lastMessageFor(c.id);
                return {
                    id: "chat-" + c.id, label: chatTitle(c), hint: messagePreview(last) || "Conversation",
                    icon: MessageSquare, keywords: "chat conversation " + chatTitle(c), run: () => openChat(c.id),
                };
            }),
        },
        {
            title: "Contacts",
            items: allContacts().slice(0, 8).map((c) => ({
                id: "contact-" + c.id, label: c.name || "Contact", hint: c.email || c.phone || c.org || "Address book",
                icon: Users, keywords: (c.email || "") + " " + (c.phone || "") + " " + (c.org || ""), run: () => openContact(c.id),
            })),
        },
    ];

    const groups = createMemo(() => {
        const q = query().trim().toLowerCase();
        const terms = q ? q.split(/\s+/).filter(Boolean) : [];
        const matches = (item) => {
            if (!terms.length)
                return true;
            const hay = (item.label + " " + (item.hint || "") + " " + (item.keywords || "") + " " + item.id).toLowerCase();
            return terms.every((t) => hay.includes(t));
        };
        const out = [
            { title: "Pages", items: pageItems().filter(matches) },
            { title: "Actions", items: actionItems().filter(matches) },
            ...resourceGroups().map((g) => ({ title: g.title, items: g.items.filter(matches) })),
        ];
        return out.filter((g) => g.items.length);
    });
    const flat = createMemo(() => groups().flatMap((g) => g.items));

    createEffect(on(query, () => setIndex(0), { defer: true }));
    createEffect(() => {
        if (!props.open)
            return;
        setQuery("");
        setIndex(0);
        queueMicrotask(() => {
            if (inputEl) {
                inputEl.focus();
                inputEl.select();
            }
        });
    });
    createEffect(() => {
        const count = flat().length;
        if (index() >= count)
            setIndex(Math.max(0, count - 1));
    });

    function runItem(item) {
        if (!item)
            return;
        closePalette();
        try {
            item.run?.();
        }
        catch (e) {
            toast(e && e.message ? e.message : String(e), "err");
        }
    }
    function onInputKey(e) {
        const list = flat();
        if (e.key === "ArrowDown") {
            e.preventDefault();
            if (list.length)
                setIndex((i) => (i + 1) % list.length);
            return;
        }
        if (e.key === "ArrowUp") {
            e.preventDefault();
            if (list.length)
                setIndex((i) => (i - 1 + list.length) % list.length);
            return;
        }
        if (e.key === "Enter") {
            e.preventDefault();
            runItem(list[index()]);
            return;
        }
        if (e.key === "Escape") {
            e.preventDefault();
            closePalette();
        }
    }
    return (<Dialog open={props.open} onOpenChange={(open) => { if (!open)
        closePalette(); }}>
      <DialogContent showCloseButton={false} class="top-[10vh] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-[640px]">
        <DialogTitle class="sr-only">Command palette</DialogTitle>
        <DialogDescription class="sr-only">Search pages, actions, resources, chats and contacts. Use arrow keys to navigate and Enter to run.</DialogDescription>
        <div class="flex items-center gap-2.5 border-b border-border/70 px-4 py-3">
          <Search class="size-4 shrink-0 text-muted-foreground"/>
          <input ref={inputEl} value={query()} onInput={(e) => setQuery(e.currentTarget.value)} onKeyDown={onInputKey} placeholder="Search commands, pages, resources, chats…" aria-label="Search commands and resources" autocomplete="off" spellcheck={false} class="h-8 min-w-0 flex-1 bg-transparent text-[14px] text-foreground outline-none placeholder:text-muted-foreground/70"/>
          <Kbd>Esc</Kbd>
        </div>
        <div class="thin-scroll max-h-[min(58vh,460px)] overflow-y-auto p-2" role="listbox" aria-label="Results">
          <Show when={flat().length} fallback={<div class="px-3 py-8 text-center text-[13px] text-muted-foreground">No matches for “{query()}”. Try a page name, resource or action.</div>}>
            <For each={groups()}>
              {(group) => (<>
                <div class="px-2.5 pt-2 pb-1 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">{group.title}</div>
                <For each={group.items}>
                  {(item) => {
                        const i = () => flat().indexOf(item);
                        return (<button type="button" role="option" aria-selected={i() === index()} onMouseEnter={() => setIndex(i())} onClick={() => runItem(item)} class={"flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors " + (i() === index() ? "bg-secondary/90 text-foreground" : "text-foreground/80 hover:bg-secondary/50")}>
                      <span class={"grid size-8 shrink-0 place-items-center rounded-lg border border-border/70 " + (i() === index() ? "border-cyan-400/30 bg-cyan-400/10 text-cyan-200" : "bg-background/45 text-muted-foreground")}>
                        <item.icon class="size-4"/>
                      </span>
                      <span class="min-w-0 flex-1">
                        <span class="block truncate text-[13px] font-medium">{item.label}</span>
                        <Show when={item.hint}><span class="block truncate text-[12px] text-muted-foreground">{item.hint}</span></Show>
                      </span>
                      <Show when={i() === index()}><CornerDownLeft class="size-3.5 shrink-0 text-muted-foreground"/></Show>
                    </button>);
                    }}
                </For>
              </>)}
            </For>
          </Show>
        </div>
        <div class="flex items-center justify-between gap-3 border-t border-border/70 bg-background/45 px-4 py-2 text-[11.5px] text-muted-foreground">
          <span class="flex items-center gap-3">
            <span class="flex items-center gap-1"><Kbd>↑</Kbd><Kbd>↓</Kbd> navigate</span>
            <span class="flex items-center gap-1"><Kbd>Enter</Kbd> run</span>
          </span>
          <span class="font-mono">{flat().length} result{flat().length === 1 ? "" : "s"}</span>
        </div>
      </DialogContent>
    </Dialog>);
}
