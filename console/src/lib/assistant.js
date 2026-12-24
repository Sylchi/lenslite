/* Built-in browser-local Assistant.
 *
 * The Assistant is a normal contact and conversation seeded in this browser,
 * but there is no host daemon, host agent process, mesh identity or signing key
 * behind it. Replies are generated locally in the tab from the state the
 * console has already loaded (cluster, chats, devices, wallet and Git). The
 * contact/device records exist so the Assistant appears in Chats, Contacts and
 * on the Vision assistant wall while everything stays on this device.
 */
import { S, save } from "./store";
import { now } from "./core";

export const ASSISTANT_CARD = Object.freeze({
    v: 1,
    kind: "agent",
    source: "assistant",
    local: true,
    nodeId: "agent-A6dAmHkHcPWvex37",
    name: "Assistant",
    capabilities: ["chat", "assistant"],
    createdAt: 1797876999646,
});

export function assistantNodeId() {
    return ASSISTANT_CARD.nodeId;
}

export function isAssistantId(id) {
    return !!id && (id === ASSISTANT_CARD.nodeId || id === "assistant:" + ASSISTANT_CARD.nodeId);
}

function formatMicros(micros) {
    const n = Number(micros) || 0;
    return (n / 1e6).toLocaleString([], { maximumFractionDigits: 6 });
}

/** Idempotently add the Assistant contact, device record and empty chat. */
export function ensureAssistantSeed(opts = {}) {
    const card = opts.card || ASSISTANT_CARD;
    const id = card.nodeId;
    const name = card.name || "Assistant";
    let changed = false;

    // 1. Personal contact card (shown in Contacts).
    const contacts = S.contacts || [];
    let contact = contacts.find((c) => c.deviceId === id || c.nodeId === id || c.kind === "agent" && c.source === "assistant");
    if (!contact) {
        contact = {
            id: "assistant:" + id,
            name,
            email: "",
            phone: "",
            org: "Vision browser",
            title: "AI assistant",
            note: "Built-in browser-local assistant. Replies are generated in this tab; nothing runs on a host.",
            deviceId: id,
            nodeId: id,
            pub: "",
            e2ePub: "",
            kind: "agent",
            tags: ["assistant"],
            source: "assistant",
            addedAt: now(),
            updatedAt: now(),
        };
        S.contacts = [contact, ...contacts.filter((c) => c.id !== contact.id)];
        changed = true;
    }
    else {
        const want = {
            name,
            org: "Vision browser",
            title: "AI assistant",
            note: "Built-in browser-local assistant. Replies are generated in this tab; nothing runs on a host.",
            pub: "",
            e2ePub: "",
            kind: "agent",
            source: "assistant",
            deviceId: id,
            nodeId: id,
        };
        for (const [key, value] of Object.entries(want)) {
            if (contact[key] !== value) {
                contact[key] = value;
                changed = true;
            }
        }
        if (!Array.isArray(contact.tags) || !contact.tags.includes("assistant")) {
            contact.tags = Array.from(new Set([...(contact.tags || []), "assistant"]));
            changed = true;
        }
    }

    // 2. Device record (always online because it lives in this tab).
    const devices = S.devices || [];
    let device = devices.find((d) => d.id === id);
    if (!device) {
        device = {
            id,
            name,
            pub: "",
            e2ePub: "",
            kind: "agent",
            source: "assistant",
            transport: "local",
            platform: "browser",
            state: "Online",
            lastSeen: now(),
            addedAt: now(),
            capabilities: (card.capabilities || []).slice(),
        };
        S.devices = [...devices, device];
        changed = true;
    }
    else {
        const want = {
            name,
            pub: "",
            e2ePub: "",
            kind: "agent",
            source: "assistant",
            transport: "local",
            platform: "browser",
            state: "Online",
        };
        for (const [key, value] of Object.entries(want)) {
            if (device[key] !== value) {
                device[key] = value;
                changed = true;
            }
        }
        if (!device.lastSeen || now() - (Number(device.lastSeen) || 0) > 60000) {
            device.lastSeen = now();
            changed = true;
        }
        if (!Array.isArray(device.capabilities) || !device.capabilities.length) {
            device.capabilities = (card.capabilities || []).slice();
            changed = true;
        }
        if (!device.addedAt) {
            device.addedAt = now();
            changed = true;
        }
    }

    // 3. Direct conversation.
    let chat = (S.chats || []).find((c) => c.deviceId === id && (c.kind || "direct") === "direct");
    if (!chat) {
        chat = {
            id: "chat_assistant",
            kind: "direct",
            title: name,
            deviceId: id,
            contactId: contact.id,
            color: "#6366f1",
            createdAt: now(),
            updatedAt: now(),
            lastPreview: "",
            unread: 0,
            pinned: true,
            muted: false,
            archived: false,
            draft: "",
        };
        S.chats = [chat, ...(S.chats || [])];
        changed = true;
    }
    if (chat.title !== name) {
        chat.title = name;
        changed = true;
    }
    if (chat.contactId !== contact.id) {
        chat.contactId = contact.id;
        changed = true;
    }
    if (changed)
        save();
    return { contact, device, chat };
}

/* ------------------------------------------------------------
   Browser-local reply engine
   ------------------------------------------------------------ */
function lineList(items, limit = 8) {
    const list = items.slice(0, limit);
    const more = items.length > limit ? `\n…and ${items.length - limit} more.` : "";
    return list.join("\n") + more;
}

function clusterSummary() {
    const pods = S.pods || [];
    const running = pods.filter((p) => p.status === "Running").length;
    const deployments = S.deployments || [];
    const nodes = S.nodes || [];
    const readyNodes = nodes.filter((n) => n.status === "Ready").length;
    const onlineDevices = (S.devices || []).filter((d) => d.state === "Online");
    return [
        `Cluster source: ${S.clusterSource === "real" ? "real Kubernetes cluster" : "local browser cluster"}.`,
        `Nodes: ${nodes.length} (${readyNodes} ready) · Namespaces: ${(S.namespaces || []).length}.`,
        `Deployments: ${deployments.length} · Pods: ${pods.length} (${running} running) · Services: ${(S.services || []).length}.`,
        `Devices: ${onlineDevices.length} online · Mesh: ${S.mesh?.status || "idle"} · Wallet: ${formatMicros(S.wallet?.balanceMicros)} MESH.`,
    ].join("\n");
}

/** Generate a deterministic reply in the browser from current console state. */
export function generateAssistantReply(text, opts = {}) {
    const raw = String(text || "").trim();
    const lower = raw.toLowerCase();
    const pods = S.pods || [];
    const deployments = S.deployments || [];
    const nodes = S.nodes || [];
    const services = S.services || [];
    const events = S.events || [];

    if (!raw)
        return "Ask me about cluster status, pods, deployments, nodes, services, events, chats, devices, wallet or Git repositories. I run entirely in this browser tab.";
    if (/^(hi|hello|hey|yo|hiya|good\s+(morning|afternoon|evening))\b/.test(lower) && raw.length < 40)
        return "Hi — I'm the built-in Vision Assistant. I run locally in this browser tab and can answer questions about the cluster, chats, devices, wallet and Git state this console has loaded. Try \"cluster status\" or \"show pods\".";
    if (/(who are you|what are you|how do you work|are you (an? )?(ai|agent|bot)|host daemon|host process|on my host)/.test(lower))
        return "I'm the browser-local Vision Assistant. There is no host daemon or remote agent behind me — every reply is generated right here in this tab from the state the console already has in IndexedDB. I can summarize and explain what is loaded, but I don't execute shell commands or mutate the cluster on my own.";
    if (/(what can you|how can you help|help me|commands|capabilities)/.test(lower))
        return [
            "I can help you read the state loaded in this browser:",
            "• \"cluster status\" — nodes, pods, deployments, services and source",
            "• \"pods\" / \"deployments\" / \"nodes\" / \"services\" — list live objects",
            "• \"events\" / \"warnings\" — recent cluster events",
            "• \"chats\" / \"devices\" / \"mesh\" — messaging and peer state",
            "• \"wallet\" — MESH time-credit balance",
            "• \"git\" / \"repos\" — GitRepository state",
            "To run kubectl commands, open the in-browser Terminal; to change an attached real cluster, use the normal UI actions or Apply YAML.",
        ].join("\n");
    if (/(time|date|today)/.test(lower) && /\b(what|current|now|today)\b/.test(lower) && raw.length < 40)
        return `It is ${new Date().toLocaleString()} on this device.`;
    if (/\b(kubectl|apply yaml|terminal|shell command)\b/.test(lower))
        return "kubectl runs in the browser Terminal dock in this console — open Terminal and use `kubectl get pods -A`, `kubectl get nodes`, `kubectl apply -f -` and similar commands against the local browser cluster. It is not connected to a host process. When a real cluster is attached, scaling, restarts, deletes, cordoning and Apply YAML go directly to its Kubernetes API server with your bearer token.";
    if (/\bpod(s)?\b/.test(lower)) {
        if (!pods.length)
            return "There are no pods loaded right now. If the browser cluster is still reconciling, wait a moment and ask again.";
        const lines = pods.map((p) => `• ${p.ns}/${p.name} — ${p.status}${p.restarts ? ` (${p.restarts} restarts)` : ""}`);
        return `Pods (${pods.length}):\n${lineList(lines, 10)}`;
    }
    if (/\b(deployment|deployments|workload|workloads|replica|replicas)\b/.test(lower)) {
        if (!deployments.length)
            return "There are no deployments loaded in this cluster right now.";
        const lines = deployments.map((d) => `• ${d.ns}/${d.name} (${d.kind || "Deployment"}) — ${d.readyReplicas ?? 0}/${d.replicas} ready${d.image ? ` · ${d.image}` : ""}`);
        return `Deployments (${deployments.length}):\n${lineList(lines, 10)}`;
    }
    if (/\bnode(s)?\b/.test(lower)) {
        if (!nodes.length)
            return "No nodes are loaded yet.";
        const lines = nodes.map((n) => `• ${n.name} — ${n.status}${n.unschedulable ? " (cordoned)" : ""}${n.roles?.length ? ` · ${n.roles.join(", ")}` : ""}`);
        return `Nodes (${nodes.length}):\n${lineList(lines, 10)}`;
    }
    if (/\b(service|services|ingress|endpoint|endpoints)\b/.test(lower)) {
        if (!services.length)
            return "There are no services in the current cluster state.";
        const lines = services.map((s) => `• ${s.ns}/${s.name} — ${s.type || "ClusterIP"}:${s.port || "—"}${s.clusterIP ? ` · ${s.clusterIP}` : ""}`);
        return `Services (${services.length}):\n${lineList(lines, 10)}`;
    }
    if (/\b(namespace|namespaces|ns)\b/.test(lower))
        return `Namespaces (${(S.namespaces || []).length}): ${(S.namespaces || []).join(", ") || "—"}. Active namespace in the UI: ${S.ns || "default"}.`;
    if (/\b(event|events|warning|warnings|error|errors)\b/.test(lower)) {
        if (!events.length)
            return "No cluster events are loaded right now.";
        const lines = events.slice(0, 10).map((e) => `• [${e.kind || "Normal"}] ${e.obj || e.reason || "event"} — ${String(e.msg || e.reason || "").slice(0, 140)}`);
        return `Recent events (${events.length}):\n${lineList(lines, 10)}`;
    }
    if (/\b(chat|chats|message|messages|conversation|conversations)\b/.test(lower)) {
        const chats = S.chats || [];
        const messages = S.messages || [];
        const recent = chats.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 6)
            .map((c) => `• ${c.title || (c.kind === "self" ? "Notes to self" : c.deviceId || c.id)} — ${messages.filter((m) => m.chatId === c.id).length} message(s)`);
        return `Chats (${chats.length}) · Messages: ${messages.length}.\n${recent.length ? lineList(recent, 6) : "No conversations yet."}`;
    }
    if (/\b(device|devices|peer|peers|mesh|online)\b/.test(lower)) {
        const devices = S.devices || [];
        const online = devices.filter((d) => d.state === "Online");
        const lines = devices.slice(0, 8).map((d) => `• ${d.name || d.id} — ${d.state || "Offline"} · ${d.transport || d.kind || "device"}`);
        return `Mesh status: ${S.mesh?.status || "idle"} · ${online.length}/${devices.length} devices online${S.mesh?.nodeId ? ` · node ${String(S.mesh.nodeId).slice(0, 12)}…` : ""}.\n${lines.length ? lineList(lines, 8) : "No devices registered yet."}`;
    }
    if (/\b(wallet|balance|mesh|token|tokens|time credit|credit)\b/.test(lower)) {
        return `MESH wallet balance: ${formatMicros(S.wallet?.balanceMicros)} MESH (${Number(S.wallet?.balanceMicros || 0)} micros).\nWallet address: ${S.wallet?.address || "not bound yet"}.\nMesh time session: ${S.meshTime?.online ? "online" : "offline"} · spent ${formatMicros(S.meshTime?.spentMicros)} MESH · ${S.wallet?.transactions?.length || 0} transaction(s) recorded.`;
    }
    if (/\b(git|repo|repos|repository|repositories|gitops|flux)\b/.test(lower)) {
        const repos = S.gitRepositories || [];
        if (!repos.length)
            return "No GitRepository sources are configured in this browser yet.";
        const lines = repos.map((r) => `• ${r.namespace || r.ns || "default"}/${r.name} — ${r.url || r.spec?.url || r.branch || "source"}`);
        return `Git repositories (${repos.length}):\n${lineList(lines, 8)}`;
    }
    if (/\b(cluster|status|overview|summary|state|how is|health)\b/.test(lower))
        return clusterSummary();
    if (/\b(open|go to|navigate|where)\b/.test(lower) && /\b(chats?|contacts?|apps?|devices?|studio|wallet|cluster|access|settings|vision|home|terminal)\b/.test(lower)) {
        const target = /\b(chats?)\b/.test(lower) ? "Chats" : /\bcontacts?\b/.test(lower) ? "Contacts" : /\bapps?\b/.test(lower) ? "Apps" : /\bdevices?\b/.test(lower) ? "Devices" : /\bstudio\b/.test(lower) ? "Studio" : /\bwallet\b/.test(lower) ? "Wallet" : /\baccess\b/.test(lower) ? "Access" : /\bsettings\b/.test(lower) ? "Settings" : /\bterminal\b/.test(lower) ? "the Terminal dock" : /\bvision\b/.test(lower) ? "Vision" : "Home";
        return `You can open ${target} from the left navigation (or the mobile tab bar), or ask the command palette with Ctrl/Cmd+K.`;
    }
    return "I'm running locally in this browser tab, so I can only answer from the state this console has loaded. I can summarize cluster status, pods, deployments, nodes, services, events, chats, devices, wallet or Git repositories. Try \"cluster status\" or \"what pods are running?\".";
}
