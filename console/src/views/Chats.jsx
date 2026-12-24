import { For, Show, createSignal, createMemo, createEffect, onMount, onCleanup, Switch, Match } from "solid-js";
import { S, save } from "@/lib/store";
import {
    chatById, chatTitle, chatSubtitle, messagesFor, lastMessageFor, unreadCountFor,
    startSelfChat, startChatWithPeer, markChatRead, deleteChat, deleteMessage,
    saveAttachment, attachmentObjectUrl, downloadAttachment, removeAttachmentBytes,
    sendMessage, retryMessage, messagePreview, newChatCandidates, sendMeshTransfer,
} from "@/lib/chat";
import { formatMesh, parseMesh } from "@/lib/wallet";
import { timeAvailableMicros } from "@/lib/mesh-time";
import { isAssistantId } from "@/lib/assistant";
import { syncRelayPeers, sendRelayPayload } from "@/lib/relay";
import { bytes, copyText } from "@/lib/core";
import { toast } from "@/lib/toast";
import { go, openInvite, confirmAction, takeChatOpenRequest } from "@/lib/ui";
import { PageHeader, CardBox, EmptyState, TimeAgo, inputCls, textareaCls, CopyChip } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { PrivilegedButton } from "@/components/PrivilegedButton";
import {
    MessageSquare, Plus, Send, Paperclip, Image as ImageIcon, File as FileIcon, Video, Download,
    Clock, Check, CheckCheck, X, LoaderCircle, Smartphone, UserPlus, Search, Trash2,
    CircleAlert, WifiOff, Bot, RefreshCw, CornerDownLeft, FileText, QrCode, ChevronLeft,
    Coins, ArrowUpRight, ArrowDownLeft, Lock,
} from "lucide-solid";

function fmtTime(ts) {
    if (!ts)
        return "";
    const d = new Date(ts);
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
function dayLabel(ts) {
    const d = new Date(ts);
    const today = new Date();
    const same = d.toDateString() === today.toDateString();
    return same ? "Today" : d.toLocaleDateString([], { month: "short", day: "numeric" });
}
function initialOf(name) {
    const s = String(name || "?").trim();
    return s ? s.slice(0, 1).toUpperCase() : "?";
}
function statusLabel(msg) {
    if (msg.from !== "me")
        return "";
    if (msg.status === "pending")
        return "Queued";
    if (msg.status === "sending")
        return "Sending";
    if (msg.status === "local")
        return "Saved locally";
    if (msg.readAt)
        return "Read";
    if (msg.status === "delivered")
        return "Delivered";
    if (msg.status === "sent")
        return "Sent";
    return msg.status || "";
}
function ContactAvatar(props) {
    return (
        <span
            class={"grid shrink-0 place-items-center rounded-full text-[12px] font-semibold text-white " + (props.class || "size-9")}
            style={{ background: props.color || "#3b82f6" }}
        >
            {props.agent ? <Bot class="size-4" /> : initialOf(props.name)}
        </span>
    );
}

function AttachmentCard(props) {
    const att = () => props.att || {};
    const [url, setUrl] = createSignal("");
    const [loading, setLoading] = createSignal(false);
    const [missing, setMissing] = createSignal(false);
    const isImage = () => String(att().mime || "").startsWith("image/");
    const isVideo = () => String(att().mime || "").startsWith("video/");
    const isAudio = () => String(att().mime || "").startsWith("audio/");
    let loaded = "";
    async function load() {
        const id = att().id;
        if (!id || loaded === id)
            return;
        loaded = id;
        setLoading(true);
        setMissing(false);
        try {
            const u = await attachmentObjectUrl(id);
            if (u) {
                setUrl(u);
            }
            else {
                setMissing(true);
            }
        }
        catch {
            setMissing(true);
        }
        finally {
            setLoading(false);
        }
    }
    createEffect(() => {
        if (att().received || att().local)
            void load();
    });
    onCleanup(() => {
        if (url())
            URL.revokeObjectURL(url());
    });
    async function save() {
        try {
            await downloadAttachment(att().id, att().name);
        }
        catch (e) {
            toast(e && e.message ? e.message : String(e), "err");
        }
    }
    return (
        <div class="overflow-hidden rounded-lg border border-border/80 bg-background/40">
            <Show when={url() && isImage()}>
                <a href={url()} target="_blank" rel="noreferrer" class="block bg-black/20">
                    <img src={url()} alt={att().name || "image"} class="max-h-72 w-full object-contain" loading="lazy" />
                </a>
            </Show>
            <Show when={url() && isVideo()}>
                <video src={url()} controls preload="metadata" class="max-h-72 w-full bg-black" />
            </Show>
            <Show when={url() && isAudio()}>
                <audio src={url()} controls class="w-full px-2 py-1" />
            </Show>
            <div class="flex items-center gap-2 px-2.5 py-2">
                <span class="grid size-8 shrink-0 place-items-center rounded-md border border-border bg-secondary/60 text-muted-foreground">
                    <Switch fallback={<FileIcon class="size-3.5" />}>
                        <Match when={isImage()}><ImageIcon class="size-3.5" /></Match>
                        <Match when={isVideo()}><Video class="size-3.5" /></Match>
                        <Match when={isAudio()}><FileText class="size-3.5" /></Match>
                    </Switch>
                </span>
                <span class="min-w-0 flex-1">
                    <span class="block truncate text-[11.5px] text-foreground/90">{att().name || "attachment"}</span>
                    <span class="block text-[10px] text-muted-foreground">
                        <Show when={!loading()} fallback={"Fetching…"}>
                            <Show when={!missing()} fallback={att().received === false ? "Waiting for file transfer…" : "Not stored on this device"}>
                                {bytes(att().size || 0)}{att().mime ? " · " + att().mime : ""}
                            </Show>
                        </Show>
                    </span>
                </span>
                <Show when={!missing() && !loading()}>
                    <Button variant="ghost" size="icon-sm" title="Download" aria-label={"Download " + (att().name || "attachment")} onClick={() => void save()}>
                        <Download class="size-3.5" />
                    </Button>
                </Show>
                <Show when={loading()}>
                    <LoaderCircle class="size-3.5 animate-spin text-muted-foreground" />
                </Show>
            </div>
            <Show when={url() && !isImage() && !isVideo() && !isAudio()}>
                <div class="border-t border-border/60">
                    <button type="button" class="flex w-full items-center justify-center gap-1.5 px-2 py-1.5 text-[11px] text-primary hover:bg-secondary/40" onClick={() => void save()}>
                        <Download class="size-3" /> Download file
                    </button>
                </div>
            </Show>
        </div>
    );
}

function TransferCard(props) {
    const t = () => props.msg?.transfer || {};
    const mine = () => !!props.mine;
    const amount = () => formatMesh(Number(t().amountMicros) || 0);
    return (
        <div class={"min-w-[220px] max-w-[300px] rounded-xl border px-3 py-2.5 " +
            (mine()
                ? "border-blue-400/30 bg-blue-500/[0.12]"
                : "border-emerald-500/30 bg-emerald-500/[0.08]")}>
            <div class="flex items-center gap-2">
                <span class={"grid size-8 shrink-0 place-items-center rounded-lg border " +
                    (mine()
                        ? "border-blue-400/25 bg-blue-500/15 text-blue-200"
                        : "border-emerald-400/25 bg-emerald-500/15 text-emerald-200")}>
                    <Show when={mine()} fallback={<ArrowDownLeft class="size-4" />}>
                        <ArrowUpRight class="size-4" />
                    </Show>
                </span>
                <div class="min-w-0 flex-1">
                    <div class="text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
                        {mine() ? "MESH sent" : "MESH received"}
                    </div>
                    <div class="font-mono text-[15px] leading-tight font-semibold text-foreground">
                        {mine() ? "−" : "+"}{amount()} <span class="text-[10.5px] font-medium text-amber-300">MESH</span>
                    </div>
                </div>
                <Lock class="size-3 shrink-0 text-muted-foreground/60" aria-hidden="true" />
            </div>
            <Show when={t().memo}>
                <div class="mt-1.5 truncate text-[11px] text-foreground/80" title={t().memo}>{t().memo}</div>
            </Show>
            <div class="mt-1.5 flex items-center justify-between gap-2 border-t border-border/50 pt-1.5 font-mono text-[9px] text-muted-foreground/80">
                <span class="truncate" title={t().txId || t().transferId || ""}>
                    {t().txId ? (t().chain === "solana" ? "solana " : "ledger ") + t().txId : "wallet transfer"}
                </span>
                <Show when={t().already}>
                    <span class="text-amber-300/90">already settled</span>
                </Show>
            </div>
        </div>
    );
}

function DraftAttachment(props) {
    const [url, setUrl] = createSignal("");
    onMount(() => {
        void attachmentObjectUrl(props.att.id).then((u) => { if (u) setUrl(u); }).catch(() => { });
    });
    onCleanup(() => { if (url()) URL.revokeObjectURL(url()); });
    const isImage = () => String(props.att.mime || "").startsWith("image/");
    return (
        <div class="flex max-w-[220px] items-center gap-2 rounded-lg border border-border bg-background/60 p-1.5">
            <Show when={isImage() && url()} fallback={
                <span class="grid size-8 shrink-0 place-items-center rounded-md bg-secondary text-muted-foreground"><FileIcon class="size-3.5" /></span>
            }>
                <img src={url()} alt="" class="size-8 rounded-md object-cover" />
            </Show>
            <span class="min-w-0 flex-1">
                <span class="block truncate text-[11px] text-foreground/90">{props.att.name}</span>
                <span class="block text-[10px] text-muted-foreground">{bytes(props.att.size || 0)}</span>
            </span>
            <Button variant="ghost" size="icon-sm" title="Remove attachment" aria-label={"Remove " + (props.att.name || "attachment")} onClick={() => props.onRemove(props.att.id)}>
                <X class="size-3.5" />
            </Button>
        </div>
    );
}

export function ChatsView() {
    const [filter, setFilter] = createSignal("");
    const [pickerOpen, setPickerOpen] = createSignal(false);
    const [mobileThread, setMobileThread] = createSignal(takeChatOpenRequest());
    const [draft, setDraft] = createSignal("");
    const [draftAtts, setDraftAtts] = createSignal([]);
    const [sending, setSending] = createSignal(false);
    const [transferOpen, setTransferOpen] = createSignal(false);
    const [transferAmount, setTransferAmount] = createSignal("");
    const [transferNote, setTransferNote] = createSignal("");
    const [transferBusy, setTransferBusy] = createSignal(false);
    let fileInput;
    let threadEl;
    let composerEl;

    const sortedChats = createMemo(() => {
        const q = filter().trim().toLowerCase();
        return (S.chats || [])
            .filter((c) => {
                if (!q)
                    return true;
                const title = chatTitle(c).toLowerCase();
                const last = messagePreview(lastMessageFor(c.id)).toLowerCase();
                return title.includes(q) || last.includes(q);
            })
            .slice()
            .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || (b.updatedAt || 0) - (a.updatedAt || 0));
    });
    const activeChat = () => chatById(S.ui.activeChatId);
    const activeMessages = () => {
        const id = S.ui.activeChatId;
        return id ? messagesFor(id).slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)) : [];
    };
    const activeDevice = () => {
        const c = activeChat();
        return c?.deviceId ? (S.devices || []).find((d) => d.id === c.deviceId) || null : null;
    };
    const activeOnline = () => activeDevice()?.state === "Online" || activeChat()?.kind === "self" || isAssistantId(activeChat()?.deviceId);
    const activeIsAgent = () => {
        const c = activeChat();
        const d = activeDevice();
        return !!(c && isAssistantId(c.deviceId)) || d?.kind === "agent" || d?.source === "agent";
    };
    const typingLabel = () => {
        const d = activeDevice();
        if (!d)
            return "";
        const t = S.ui.typing?.[d.id];
        if (!t || !t.state || t.state === "idle")
            return "";
        if (t.state === "working")
            return activeIsAgent() ? "Assistant is thinking…" : "Typing…";
        return "Typing…";
    };
    const candidates = () => newChatCandidates().filter((c) => !(S.chats || []).some((ch) => ch.deviceId === c.id));

    function selectChat(id, openThread = true) {
        S.ui.activeChatId = id;
        save();
        const chat = chatById(id);
        if (chat) {
            const unread = (S.messages || []).filter((m) => m.chatId === id && m.from !== "me" && !m.readAt);
            markChatRead(id);
            if (chat.deviceId && unread.length && !isAssistantId(chat.deviceId)) {
                for (const m of unread.slice(-20))
                    void sendRelayPayload(chat.deviceId, { t: "chat-read", messageId: m.id }).catch(() => { });
            }
        }
        setPickerOpen(false);
        if (openThread)
            setMobileThread(true);
    }
    function startSelf() {
        const c = startSelfChat();
        selectChat(c.id);
    }
    async function startChatWith(peer) {
        try {
            const chat = await startChatWithPeer(peer);
            if (chat)
                selectChat(chat.id);
        }
        catch (e) {
            toast(e && e.message ? e.message : String(e), "err");
        }
    }
    function askDeleteChat() {
        const chat = activeChat();
        if (!chat)
            return;
        if (isAssistantId(chat.deviceId)) {
            toast("The Assistant conversation is permanent — clear individual messages instead", "info");
            return;
        }
        confirmAction({
            title: "Delete conversation",
            sub: chatTitle(chat),
            body: "Removes this conversation and its message history from this device. Attachment files stay in local IndexedDB.",
            confirmLabel: "Delete chat",
            onConfirm: () => deleteChat(chat.id),
        });
    }
    async function pickFiles(e) {
        const input = e.currentTarget;
        const files = Array.from(input.files || []);
        input.value = "";
        if (!files.length)
            return;
        for (const file of files) {
            try {
                const meta = await saveAttachment(file);
                setDraftAtts((prev) => [...prev, meta]);
            }
            catch (err) {
                toast((file.name || "File") + ": " + (err && err.message ? err.message : String(err)), "err");
            }
        }
        composerEl?.focus?.();
    }
    async function removeDraftAtt(id) {
        setDraftAtts((prev) => prev.filter((a) => a.id !== id));
        await removeAttachmentBytes(id);
    }
    async function sendDraft() {
        const chat = activeChat();
        if (!chat || sending())
            return;
        const text = draft().trim();
        const atts = draftAtts();
        if (!text && !atts.length)
            return;
        setSending(true);
        try {
            await sendMessage(chat.id, { text, attachments: atts });
            setDraft("");
            setDraftAtts([]);
            composerEl?.focus?.();
        }
        catch (e) {
            toast(e && e.message ? e.message : String(e), "err");
        }
        finally {
            setSending(false);
        }
    }
    async function submitTransfer() {
        const chat = activeChat();
        if (!chat || transferBusy())
            return;
        const micros = parseMesh(transferAmount());
        if (!micros) {
            toast("Enter a MESH amount with up to 6 decimals", "err");
            return;
        }
        const available = timeAvailableMicros();
        if (micros > available) {
            toast("Insufficient MESH time credit: have " + formatMesh(available) + " MESH available", "err");
            return;
        }
        setTransferBusy(true);
        try {
            const res = await sendMeshTransfer(chat.id, { amountMicros: micros, memo: transferNote() });
            setTransferOpen(false);
            setTransferAmount("");
            setTransferNote("");
            toast("Sent " + formatMesh(micros) + " MESH · " + (res.transaction?.id || "transfer recorded"), "ok");
        }
        catch (e) {
            toast(e && e.message ? e.message : String(e), "err");
        }
        finally {
            setTransferBusy(false);
        }
    }
    function onComposerKey(e) {
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
            e.preventDefault();
            void sendDraft();
        }
    }
    async function retry(msg) {
        try {
            await retryMessage(msg.id);
        }
        catch (e) {
            toast(e && e.message ? e.message : String(e), "err");
        }
    }

    onMount(() => {
        if (!S.ui.activeChatId || !chatById(S.ui.activeChatId)) {
            const first = sortedChats()[0];
            if (first)
                selectChat(first.id, false);
        }
        else {
            const c = chatById(S.ui.activeChatId);
            const unread = (S.messages || []).filter((m) => m.chatId === c.id && m.from !== "me" && !m.readAt);
            if (unread.length) {
                markChatRead(c.id);
                if (c.deviceId && !isAssistantId(c.deviceId))
                    for (const m of unread.slice(-20))
                        void sendRelayPayload(c.deviceId, { t: "chat-read", messageId: m.id }).catch(() => { });
            }
        }
        syncRelayPeers();
    });

    createEffect(() => {
        const id = S.ui.activeChatId;
        if (!id)
            return;
        const hasUnread = (S.messages || []).some((m) => m.chatId === id && m.from !== "me" && !m.readAt);
        if (hasUnread && document.visibilityState === "visible")
            markChatRead(id);
    });
    createEffect(() => {
        S.ui.activeChatId;
        setTransferOpen(false);
        setTransferAmount("");
        setTransferNote("");
        setTransferBusy(false);
    });
    createEffect(() => {
        // Scroll to the newest message whenever the thread grows or changes.
        activeMessages().length;
        typingLabel();
        const el = threadEl;
        if (el)
            setTimeout(() => { if (el.isConnected) el.scrollTop = el.scrollHeight; }, 15);
    });

    return (
        <div class="mx-auto flex h-full w-full max-w-[1400px] flex-col px-4 py-5 lg:px-6">
            <PageHeader
                title="Chats"
                sub="Direct end-to-end encrypted messaging with your devices and mesh contacts."
                actions={
                    <>
                        <Button variant="outline" size="sm" onClick={() => openInvite("invite")}>
                            <QrCode class="size-3.5" /> Invite
                        </Button>
                        <Button size="sm" aria-expanded={pickerOpen()} aria-controls="new-chat-picker" onClick={() => setPickerOpen((v) => !v)}>
                            <Plus class="size-3.5" /> New chat
                        </Button>
                    </>
                }
            />
            <div class="grid min-h-0 flex-1 gap-4 lg:grid-cols-[320px_minmax(0,1fr)]" style={{ height: "calc(100dvh - 190px)" }}>
                <CardBox class={(mobileThread() ? "hidden " : "flex ") + "min-h-0 flex-col lg:flex"} bodyClass="flex min-h-0 flex-1 flex-col">
                    <div class="border-b border-border p-2.5">
                        <div class="relative">
                            <Search class="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground/70" />
                            <input class={inputCls + " h-8 pl-8"} value={filter()} onInput={(e) => setFilter(e.currentTarget.value)} placeholder="Search chats…" aria-label="Search conversations" autocomplete="off" />
                        </div>
                        <Show when={pickerOpen()}>
                            <div id="new-chat-picker" class="mt-2 space-y-1 rounded-lg border border-border bg-background/70 p-1.5">
                                <button type="button" class="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] text-foreground/85 hover:bg-secondary/60" onClick={startSelf} aria-label="Start a private notes-to-self conversation">
                                    <span class="grid size-7 place-items-center rounded-full bg-sky-500/20 text-sky-300"><MessageSquare class="size-3.5" /></span>
                                    <span class="min-w-0 flex-1">
                                        <span class="block">Notes to self</span>
                                        <span class="block text-[10px] text-muted-foreground">Local-only scratchpad on this device</span>
                                    </span>
                                </button>
                                <For each={candidates()} fallback={<div class="px-2 py-1 text-[10.5px] text-muted-foreground">No other contacts yet. Invite a device or add a mesh contact.</div>}>
                                    {(peer) => (
                                        <button type="button" class="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-secondary/60" onClick={() => void startChatWith(peer)} aria-label={"Start chat with " + peer.name}>
                                            <ContactAvatar name={peer.name} agent={peer.kind === "agent"} color={peer.kind === "agent" ? "#6366f1" : "#3b82f6"} class="size-7 text-[10px]" />
                                            <span class="min-w-0 flex-1">
                                                <span class="block truncate text-[12px] text-foreground/90">{peer.name}</span>
                                                <span class="block truncate text-[10px] text-muted-foreground">{peer.subtitle}</span>
                                            </span>
                                        </button>
                                    )}
                                </For>
                            </div>
                        </Show>
                    </div>
                    <div class="thin-scroll min-h-0 flex-1 overflow-y-auto">
                        <Show when={sortedChats().length} fallback={<div class="p-5 text-center text-[11.5px] leading-relaxed text-muted-foreground">No conversations yet. Start a chat with the Assistant or invite a device.</div>}>
                            <For each={sortedChats()}>
                                {(chat) => {
                                    const last = () => lastMessageFor(chat.id);
                                    const unread = () => unreadCountFor(chat.id);
                                    const active = () => S.ui.activeChatId === chat.id;
                                    const dev = () => chat.deviceId ? (S.devices || []).find((d) => d.id === chat.deviceId) : null;
                                    const online = () => chat.kind === "self" || dev()?.state === "Online";
                                    const agent = () => chat.kind !== "self" && (isAssistantId(chat.deviceId) || dev()?.source === "agent");
                                    return (
                                        <button
                                            type="button"
                                            class={"flex w-full items-center gap-2.5 border-b border-border/50 px-3 py-2.5 text-left transition last:border-0 " + (active() ? "bg-secondary/60" : "hover:bg-secondary/35")}
                                            onClick={() => selectChat(chat.id)}
                                            aria-current={active() ? "true" : undefined}
                                        >
                                            <span class="relative">
                                                <ContactAvatar name={chatTitle(chat)} agent={agent()} color={chat.color} />
                                                <Show when={chat.kind !== "self"}>
                                                    <span class={"absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-card " + (online() ? "bg-emerald-400" : "bg-zinc-500")} />
                                                </Show>
                                            </span>
                                            <span class="min-w-0 flex-1">
                                                <span class="flex items-center gap-1.5">
                                                    <span class="min-w-0 flex-1 truncate text-[12.5px] font-medium text-foreground">{chatTitle(chat)}</span>
                                                    <Show when={last()}>
                                                        <span class="shrink-0 font-mono text-[9.5px] text-muted-foreground/70">{fmtTime(last()?.createdAt)}</span>
                                                    </Show>
                                                </span>
                                                <span class="mt-0.5 flex items-center gap-1.5">
                                                    <span class="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">{messagePreview(last())}</span>
                                                    <Show when={chat.pinned}><span class="text-[9px] text-amber-300">PIN</span></Show>
                                                    <Show when={unread() > 0}>
                                                        <span class="grid h-4 min-w-4 place-items-center rounded-full bg-blue-500 px-1 text-[9.5px] font-semibold text-white">{unread()}</span>
                                                    </Show>
                                                </span>
                                            </span>
                                        </button>
                                    );
                                }}
                            </For>
                        </Show>
                    </div>
                </CardBox>

                <CardBox class={(mobileThread() ? "flex " : "hidden ") + "min-h-0 flex-col lg:flex"} bodyClass="flex min-h-0 flex-1 flex-col">
                    <Show
                        when={activeChat()}
                        fallback={
                            <div class="grid flex-1 place-items-center p-6">
                                <EmptyState icon={MessageSquare} title="Pick a conversation" body="Choose a chat on the left or start a new one with the Assistant, a trusted device or a mesh contact.">
                                    <Button size="sm" onClick={() => setPickerOpen(true)}><Plus class="size-3.5" /> New chat</Button>
                                </EmptyState>
                            </div>
                        }
                    >
                        {(chat) => {
                            const dev = () => activeDevice();
                            const online = () => activeOnline();
                            const agent = () => activeIsAgent();
                            return (
                                <>
                                    <div class="flex items-center gap-2 border-b border-border px-3 py-2.5 sm:gap-2.5 sm:px-4">
                                        <button type="button" class="grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground transition hover:bg-secondary/60 hover:text-foreground lg:hidden" title="Back to conversations" aria-label="Back to conversations" onClick={() => setMobileThread(false)}>
                                            <ChevronLeft class="size-4" />
                                        </button>
                                        <ContactAvatar name={chatTitle(chat())} agent={agent()} color={chat().color} />
                                        <div class="min-w-0 flex-1">
                                            <div class="flex items-center gap-2">
                                                <span class="truncate text-[13px] font-semibold text-foreground">{chatTitle(chat())}</span>
                                                <Show when={agent()}>
                                                    <Badge variant="outline" class="border-indigo-500/30 bg-indigo-500/10 text-[9.5px] text-indigo-200">Assistant</Badge>
                                                </Show>
                                                <Show when={dev()?.fingerprint?.verified || dev()?.source === "invite" || dev()?.source === "joined"}>
                                                    <Badge variant="outline" class="border-emerald-500/30 bg-emerald-500/10 text-[9.5px] text-emerald-200">verified device</Badge>
                                                </Show>
                                            </div>
                                            <div class="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                                                <span class={"size-1.5 rounded-full " + (online() ? "bg-emerald-400" : "bg-zinc-500")} />
                                                <span class="truncate">{chatSubtitle(chat())}</span>
                                            </div>
                                        </div>
                                        <Show when={chat().kind !== "self" && dev() && !isAssistantId(chat().deviceId)}>
                                            <div class="hidden sm:block">
                                                <CopyChip text={dev().id} display={dev().id.slice(0, 12) + "…"} />
                                            </div>
                                        </Show>
                                        <Show when={!isAssistantId(chat().deviceId)}>
                                            <Button variant="ghost" size="icon-sm" title="Delete conversation" aria-label="Delete conversation" onClick={askDeleteChat}>
                                                <Trash2 class="size-3.5" />
                                            </Button>
                                        </Show>
                                    </div>

                                    <Show when={chat().kind !== "self" && !online()}>
                                        <div class="flex items-start gap-2 border-b border-border bg-amber-500/[0.06] px-4 py-2 text-[11px] leading-relaxed text-amber-100/85">
                                            <WifiOff class="mt-0.5 size-3.5 shrink-0" />
                                            <span>{chatTitle(chat())} is offline. Messages stay queued on this device and deliver automatically when it reconnects over the mesh gateway.</span>
                                        </div>
                                    </Show>

                                    <div ref={threadEl} role="log" aria-live="polite" aria-relevant="additions text" aria-label="Conversation messages" class="thin-scroll min-h-0 flex-1 space-y-3 overflow-y-auto bg-background/25 px-4 py-4">
                                        <Show when={activeMessages().length} fallback={
                                            <div class="grid h-full place-items-center p-6">
                                                <div class="max-w-md text-center">
                                                    <div class="mx-auto mb-3 grid size-11 place-items-center rounded-xl border border-border bg-secondary/50 text-muted-foreground">
                                                        <MessageSquare class="size-5" />
                                                    </div>
                                                    <div class="text-[13px] font-medium text-foreground">
                                                        {chat().kind === "self" ? "Notes to self" : "Start the conversation"}
                                                    </div>
                                                    <p class="mt-1 text-[11.5px] leading-relaxed text-muted-foreground">
                                                        {chat().kind === "self"
                                                            ? "Anything you send here is stored only on this device — handy for links, drafts and files."
                                                            : agent()
                                                                ? "Ask the built-in Assistant about your cluster, pods, deployments, devices, chats, wallet or Git state. Replies are generated locally in this browser tab — nothing runs on a host."
                                                                : "Send text, photos, videos or files. Messages are wrapped in end-to-end encrypted envelopes before they reach the mesh gateway."}
                                                    </p>
                                                </div>
                                            </div>
                                        }>
                                            <For each={activeMessages()}>
                                                {(m, i) => {
                                                    const prev = () => activeMessages()[i() - 1];
                                                    const showDay = () => !prev() || dayLabel(prev().createdAt) !== dayLabel(m.createdAt);
                                                    const mine = () => m.from === "me";
                                                    const label = () => statusLabel(m);
                                                    return (
                                                        <>
                                                            <Show when={showDay()}>
                                                                <div class="flex items-center gap-2 py-1">
                                                                    <span class="h-px flex-1 bg-border/60" />
                                                                    <span class="text-[9.5px] font-medium tracking-wide text-muted-foreground/70 uppercase">{dayLabel(m.createdAt)}</span>
                                                                    <span class="h-px flex-1 bg-border/60" />
                                                                </div>
                                                            </Show>
                                                            <div class={"flex items-end gap-2 " + (mine() ? "justify-end" : "justify-start")}>
                                                                <Show when={!mine()}>
                                                                    <ContactAvatar name={chatTitle(chat())} agent={agent()} color={chat().color} class="size-7 text-[10px]" />
                                                                </Show>
                                                                <div class={"max-w-[82%] space-y-1.5 " + (mine() ? "items-end" : "")}>
                                                                    <Show
                                                                        when={m.kind === "transfer" && m.transfer}
                                                                        fallback={
                                                                            <div class={"rounded-2xl px-3 py-2 text-[12.5px] leading-relaxed whitespace-pre-wrap break-words " +
                                                                                (mine()
                                                                                    ? "rounded-br-sm bg-blue-500/85 text-white"
                                                                                    : "rounded-bl-sm border border-border bg-card text-foreground/90")}>
                                                                                <Show when={m.text}>
                                                                                    <div>{m.text}</div>
                                                                                </Show>
                                                                                <Show when={Array.isArray(m.attachments) && m.attachments.length}>
                                                                                    <div class={"space-y-1.5 " + (m.text ? "mt-2" : "")}>
                                                                                        <For each={m.attachments}>
                                                                                            {(att) => <AttachmentCard att={att} />}
                                                                                        </For>
                                                                                    </div>
                                                                                </Show>
                                                                            </div>
                                                                        }
                                                                    >
                                                                        <TransferCard msg={m} mine={mine()} />
                                                                    </Show>
                                                                    <Show when={m.error}>
                                                                        <div class="flex items-center gap-1 text-[10px] text-red-300"><CircleAlert class="size-3" /> {m.error}</div>
                                                                    </Show>
                                                                    <div class={"flex items-center gap-1.5 text-[9.5px] text-muted-foreground/80 " + (mine() ? "justify-end" : "")}>
                                                                        <span>{fmtTime(m.createdAt)}</span>
                                                                        <Show when={mine()}>
                                                                            <span class={label() === "Read" ? "text-sky-300" : ""}>{label()}</span>
                                                                            <Show when={m.status === "pending" || m.status === "sending"}>
                                                                                <Show when={m.status === "sending"} fallback={
                                                                                    <button type="button" class="inline-flex items-center gap-1 text-amber-300 hover:underline" onClick={() => void retry(m)}>
                                                                                        <Clock class="size-2.5" /> retry
                                                                                    </button>
                                                                                }>
                                                                                    <LoaderCircle class="size-2.5 animate-spin" />
                                                                                </Show>
                                                                            </Show>
                                                                            <Show when={m.status === "delivered" || m.status === "sent"}>
                                                                                <CheckCheck class="size-3 text-sky-300/80" />
                                                                            </Show>
                                                                        </Show>
                                                                        <Show when={!mine() && !isAssistantId(chat().deviceId)}>
                                                                            <button type="button" class="grid size-5 place-items-center rounded text-muted-foreground/60 hover:bg-red-500/10 hover:text-red-300" title="Delete message" aria-label="Delete message" onClick={() => deleteMessage(m.id)}>
                                                                                <X class="size-2.5" />
                                                                            </button>
                                                                        </Show>
                                                                    </div>
                                                                </div>
                                                            </div>
                                                        </>
                                                    );
                                                }}
                                            </For>
                                        </Show>
                                        <Show when={typingLabel()}>
                                            <div class="flex items-center gap-2 text-[11px] text-muted-foreground">
                                                <LoaderCircle class="size-3.5 animate-spin" />
                                                {typingLabel()}
                                            </div>
                                        </Show>
                                    </div>

                                    <div class="border-t border-border bg-card px-3 py-2.5">
                                        <Show when={transferOpen() && chat().kind !== "self" && !agent()}>
                                            <div class="mb-2.5 rounded-xl border border-amber-500/30 bg-amber-500/[0.05] p-2.5">
                                                <div class="mb-2 flex items-center gap-2">
                                                    <span class="grid size-7 shrink-0 place-items-center rounded-lg border border-amber-500/25 bg-amber-500/10 text-amber-300"><Coins class="size-3.5" /></span>
                                                    <div class="min-w-0 flex-1">
                                                        <div class="text-[11.5px] font-medium text-amber-100">Send MESH to {chatTitle(chat())}</div>
                                                        <div class="text-[10px] text-muted-foreground">
                                                            Available time credit <span class="font-mono text-foreground/80">{formatMesh(timeAvailableMicros())}</span> MESH · {S.mesh?.status === "connected" ? "sends on Solana to the recipient's bound wallet" : "mesh gateway offline"}
                                                        </div>
                                                    </div>
                                                    <Button variant="ghost" size="icon-sm" title="Close transfer" aria-label="Close send MESH panel" onClick={() => setTransferOpen(false)}>
                                                        <X class="size-3.5" />
                                                    </Button>
                                                </div>
                                                <div class="grid gap-2 sm:grid-cols-[130px_minmax(0,1fr)]">
                                                    <label class="block">
                                                        <span class="mb-0.5 block text-[10px] text-muted-foreground">Amount (MESH)</span>
                                                        <input class={inputCls + " h-8 font-mono text-[11.5px]"} value={transferAmount()} onInput={(e) => setTransferAmount(e.currentTarget.value)} aria-label="MESH amount to send" inputmode="decimal" placeholder="1.5" spellcheck={false} />
                                                    </label>
                                                    <label class="block">
                                                        <span class="mb-0.5 block text-[10px] text-muted-foreground">Note (optional)</span>
                                                        <input class={inputCls + " h-8 text-[11px]"} value={transferNote()} onInput={(e) => setTransferNote(e.currentTarget.value)} aria-label="Transfer note" placeholder="What is this for?" maxLength={200} spellcheck={false} />
                                                    </label>
                                                </div>
                                                <div class="mt-2 flex flex-wrap items-center gap-2">
                                                    <PrivilegedButton size="sm" class="h-8" action={"sending " + (transferAmount().trim() || "MESH") + " MESH to " + chatTitle(chat())} disabled={transferBusy() || !transferAmount().trim() || S.mesh?.status !== "connected"} onClick={() => void submitTransfer()}>
                                                        <Show when={transferBusy()} fallback={<Send class="size-3.5" />}>
                                                            <LoaderCircle class="size-3.5 animate-spin" />
                                                        </Show>
                                                        {transferBusy() ? "Sending…" : "Send MESH"}
                                                    </PrivilegedButton>
                                                    <span class="text-[10px] leading-relaxed text-muted-foreground">
                                                        Sends time-credit MESH directly to the recipient's bound Solana wallet and posts a receipt in this chat. One MESH is also spent per symbol for chat messages.
                                                    </span>
                                                </div>
                                            </div>
                                        </Show>
                                        <Show when={draftAtts().length}>
                                            <div class="mb-2 flex flex-wrap gap-2">
                                                <For each={draftAtts()}>
                                                    {(att) => <DraftAttachment att={att} onRemove={(id) => void removeDraftAtt(id)} />}
                                                </For>
                                            </div>
                                        </Show>
                                        <div class="flex items-end gap-2">
                                            <input ref={fileInput} type="file" multiple aria-label="Attach photos, videos or files" class="hidden" onChange={(e) => void pickFiles(e)} />
                                            <Button variant="ghost" size="icon-sm" title="Attach photos, videos or files" aria-label="Attach photos, videos or files" class="mb-1 shrink-0" onClick={() => fileInput?.click()}>
                                                <Paperclip class="size-4" />
                                            </Button>
                                            <Show when={chat().kind !== "self" && !agent()}>
                                                <Button variant={transferOpen() ? "default" : "ghost"} size="icon-sm" title="Send MESH balance" aria-label="Send MESH balance" aria-pressed={transferOpen()} class="mb-1 shrink-0" onClick={() => setTransferOpen((v) => !v)}>
                                                    <Coins class="size-4" />
                                                </Button>
                                            </Show>
                                            <textarea
                                                ref={composerEl}
                                                class={textareaCls + " max-h-36 min-h-9 min-w-0 flex-1 resize-none py-2"}
                                                rows={1}
                                                aria-label={chat().kind === "self" ? "Write a note to yourself" : agent() ? "Message the Assistant" : "Write an encrypted message"}
                                                value={draft()}
                                                onInput={(e) => {
                                                    setDraft(e.currentTarget.value);
                                                    const el = e.currentTarget;
                                                    el.style.height = "auto";
                                                    el.style.height = Math.min(144, el.scrollHeight) + "px";
                                                }}
                                                onKeyDown={onComposerKey}
                                                placeholder={chat().kind === "self" ? "Write a note to yourself…" : agent() ? "Message the Assistant…" : "Write an encrypted message…"}
                                            />
                                            <Button size="sm" class="mb-0.5 h-9 shrink-0" aria-label="Send message" disabled={sending() || (!draft().trim() && !draftAtts().length)} onClick={() => void sendDraft()}>
                                                <Show when={sending()} fallback={<Send class="size-3.5" />}>
                                                    <LoaderCircle class="size-3.5 animate-spin" />
                                                </Show>
                                                <span class="hidden sm:inline">Send</span>
                                            </Button>
                                        </div>
                                        <div class="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 px-1 text-[10px] text-muted-foreground/80">
                                            <span><CornerDownLeft class="mr-1 inline size-2.5" />Enter to send · Shift+Enter for a new line</span>
                                            <Show when={chat().kind !== "self"}>
                                                <span>· {online() ? "End-to-end encrypted" : "Queued locally"}</span>
                                            </Show>
                                            <Show when={agent()}>
                                                <span>· Replies generated in this browser</span>
                                            </Show>
                                        </div>
                                    </div>
                                </>
                            );
                        }}
                    </Show>
                </CardBox>
            </div>
        </div>
    );
}
