import { For, Show, createSignal, createMemo, createEffect, onMount, onCleanup } from "solid-js";
import { S } from "@/lib/store";
import {
    chatById, chatTitle, chatSubtitle, messagesFor, lastMessageFor, messagePreview, unreadChatCount,
    markChatRead, sendMessage, sendMeshTransfer, retryMessage, deleteMessage,
} from "@/lib/chat";
import { sendRelayPayload } from "@/lib/relay";
import { formatMesh, parseMesh } from "@/lib/wallet";
import { timeAvailableMicros } from "@/lib/mesh-time";
import { toast } from "@/lib/toast";
import { openChat } from "@/lib/ui";
import { isAssistantId } from "@/lib/assistant";
import { Button } from "@/components/ui/button";
import { PrivilegedButton } from "@/components/PrivilegedButton";
import {
    MessageSquare, X, Send, Bot, ArrowUpRight, ArrowDownLeft, Maximize2, CheckCheck,
    Clock, LoaderCircle, CircleAlert, Coins, Paperclip,
} from "lucide-solid";

export const [chatHeadChatId, setChatHeadChatId] = createSignal(null);
export function openChatHead(chatId) {
    setChatHeadChatId(chatId || null);
}
export function closeChatHead() {
    setChatHeadChatId(null);
}

function fmtTime(ts) {
    if (!ts)
        return "";
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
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
        return "Saved";
    if (msg.readAt)
        return "Read";
    if (msg.status === "delivered")
        return "Delivered";
    if (msg.status === "sent")
        return "Sent";
    return msg.status || "";
}

function HeadAvatar(props) {
    return (
        <span
            class={"grid shrink-0 place-items-center rounded-full text-[12px] font-semibold text-white " + (props.class || "size-9")}
            style={{ background: props.color || "#3b82f6" }}
        >
            {props.agent ? <Bot class="size-4" /> : initialOf(props.name)}
        </span>
    );
}

export function ChatHeads() {
    const visible = () => S.view !== "chats";
    const heads = createMemo(() => {
        return (S.chats || [])
            .filter((c) => !c.archived)
            .slice()
            .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || (b.updatedAt || 0) - (a.updatedAt || 0))
            .slice(0, 5);
    });
    const activeChat = () => {
        const id = chatHeadChatId();
        return id ? chatById(id) : null;
    };
    const activeDevice = () => {
        const c = activeChat();
        return c?.deviceId ? (S.devices || []).find((d) => d.id === c.deviceId) || null : null;
    };
    const activeOnline = () => activeDevice()?.state === "Online" || activeChat()?.kind === "self";
    const activeIsAgent = () => {
        const d = activeDevice();
        return isAssistantId(activeChat()?.deviceId) || d?.kind === "agent" || d?.source === "agent";
    };
    const activeMessages = () => {
        const id = chatHeadChatId();
        if (!id)
            return [];
        return messagesFor(id).slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)).slice(-60);
    };

    const [draft, setDraft] = createSignal("");
    const [sending, setSending] = createSignal(false);
    const [transferOpen, setTransferOpen] = createSignal(false);
    const [transferAmount, setTransferAmount] = createSignal("");
    const [transferNote, setTransferNote] = createSignal("");
    const [transferBusy, setTransferBusy] = createSignal(false);
    let listEl;
    let inputEl;

    function toggleChat(chatId) {
        const next = chatHeadChatId() === chatId ? null : chatId;
        setChatHeadChatId(next);
        if (next) {
            const c = chatById(next);
            const unread = (S.messages || []).filter((m) => m.chatId === next && m.from !== "me" && !m.readAt);
            markChatRead(next);
            if (c?.deviceId && unread.length && !isAssistantId(c.deviceId)) {
                for (const m of unread.slice(-20))
                    void sendRelayPayload(c.deviceId, { t: "chat-read", messageId: m.id }).catch(() => { });
            }
            setTimeout(() => inputEl?.focus?.(), 60);
        }
    }
    function closePanel() {
        setChatHeadChatId(null);
        setTransferOpen(false);
    }
    function openFull() {
        const id = chatHeadChatId();
        setChatHeadChatId(null);
        if (id)
            openChat(id);
        else
            openChat(null);
    }
    async function sendDraft() {
        const chat = activeChat();
        if (!chat || sending())
            return;
        const text = draft().trim();
        if (!text)
            return;
        setSending(true);
        try {
            await sendMessage(chat.id, { text });
            setDraft("");
            inputEl?.focus?.();
        }
        catch (e) {
            toast(e && e.message ? e.message : String(e), "err");
        }
        finally {
            setSending(false);
        }
    }
    function onComposerKey(e) {
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
            e.preventDefault();
            void sendDraft();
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
    async function retry(msg) {
        try {
            await retryMessage(msg.id);
        }
        catch (e) {
            toast(e && e.message ? e.message : String(e), "err");
        }
    }

    createEffect(() => {
        chatHeadChatId();
        setTransferOpen(false);
        setTransferAmount("");
        setTransferNote("");
        setTransferBusy(false);
        setDraft("");
    });
    createEffect(() => {
        const chat = activeChat();
        if (!chat)
            return;
        const unread = (S.messages || []).filter((m) => m.chatId === chat.id && m.from !== "me" && !m.readAt);
        if (unread.length && document.visibilityState === "visible") {
            markChatRead(chat.id);
            if (chat.deviceId) {
                for (const m of unread.slice(-20))
                    void sendRelayPayload(chat.deviceId, { t: "chat-read", messageId: m.id }).catch(() => { });
            }
        }
    });
    createEffect(() => {
        activeMessages().length;
        const el = listEl;
        if (el)
            setTimeout(() => { if (el.isConnected) el.scrollTop = el.scrollHeight; }, 20);
    });
    createEffect(() => {
        if (!visible())
            closePanel();
    });
    function onKey(e) {
        if (e.key === "Escape" && chatHeadChatId()) {
            e.preventDefault();
            closePanel();
        }
    }
    onMount(() => {
        window.addEventListener("keydown", onKey);
        onCleanup(() => window.removeEventListener("keydown", onKey));
    });

    return (
        <Show when={visible()}>
            <div class="chatheads-dock pointer-events-none fixed right-3 z-[95] flex flex-col items-end gap-2 sm:right-4">
                <Show when={activeChat()}>
                    {(chat) => {
                        const dev = () => activeDevice();
                        const online = () => activeOnline();
                        const agent = () => activeIsAgent();
                        return (
                            <div
                                class="chatheads-panel pointer-events-auto flex max-h-[min(460px,calc(100dvh-190px))] w-[min(380px,calc(100vw-1.5rem))] flex-col overflow-hidden rounded-2xl border border-border/80 bg-card shadow-2xl"
                                role="dialog"
                                aria-label={"Quick chat with " + chatTitle(chat())}
                            >
                                <div class="flex items-center gap-2 border-b border-border px-3 py-2.5">
                                    <HeadAvatar name={chatTitle(chat())} agent={agent()} color={chat().color} class="size-8 text-[11px]" />
                                    <div class="min-w-0 flex-1">
                                        <div class="flex items-center gap-1.5">
                                            <span class="truncate text-[12.5px] font-semibold text-foreground">{chatTitle(chat())}</span>
                                            <span class={"size-1.5 shrink-0 rounded-full " + (online() ? "bg-emerald-400" : "bg-zinc-500")} />
                                        </div>
                                        <div class="truncate text-[10px] text-muted-foreground">{chatSubtitle(chat())}</div>
                                    </div>
                                    <Button variant="ghost" size="icon-sm" title="Open full chat" aria-label="Open full chat" onClick={openFull}>
                                        <Maximize2 class="size-3.5" />
                                    </Button>
                                    <Button variant="ghost" size="icon-sm" title="Close chat" aria-label="Close quick chat" onClick={closePanel}>
                                        <X class="size-3.5" />
                                    </Button>
                                </div>

                                <div ref={listEl} class="thin-scroll min-h-0 flex-1 space-y-2 overflow-y-auto bg-background/30 px-3 py-3" role="log" aria-live="polite" aria-label="Recent messages">
                                    <Show when={activeMessages().length} fallback={
                                        <div class="py-6 text-center text-[11px] leading-relaxed text-muted-foreground">
                                            {chat().kind === "self" ? "Write a private note to yourself." : activeIsAgent() ? "No messages yet. Ask the built-in Assistant about cluster, chat, device, wallet or Git state." : "No messages yet. Say hello or send MESH."}
                                        </div>
                                    }>
                                        <For each={activeMessages()}>
                                            {(m) => {
                                                const mine = () => m.from === "me";
                                                const isTransfer = () => m.kind === "transfer" && !!m.transfer;
                                                return (
                                                    <div class={"flex " + (mine() ? "justify-end" : "justify-start")}>
                                                        <div class="max-w-[86%] space-y-1">
                                                            <Show
                                                                when={isTransfer()}
                                                                fallback={
                                                                    <div class={"rounded-2xl px-2.5 py-1.5 text-[12px] leading-relaxed break-words whitespace-pre-wrap " +
                                                                        (mine()
                                                                            ? "rounded-br-sm bg-blue-500/85 text-white"
                                                                            : "rounded-bl-sm border border-border bg-card text-foreground/90")}>
                                                                        <Show when={m.text}>
                                                                            <div>{m.text}</div>
                                                                        </Show>
                                                                        <Show when={Array.isArray(m.attachments) && m.attachments.length}>
                                                                            <div class="mt-1 flex items-center gap-1 text-[10.5px] opacity-80">
                                                                                <Paperclip class="size-3" />
                                                                                {m.attachments.length === 1 ? (m.attachments[0].name || "attachment") : m.attachments.length + " attachments"}
                                                                            </div>
                                                                        </Show>
                                                                    </div>
                                                                }
                                                            >
                                                                <div class={"rounded-xl border px-2.5 py-1.5 " + (mine() ? "border-blue-400/30 bg-blue-500/[0.12]" : "border-emerald-500/30 bg-emerald-500/[0.08]")}>
                                                                    <div class="flex items-center gap-1.5">
                                                                        <Show when={mine()} fallback={<ArrowDownLeft class="size-3.5 text-emerald-300" />}>
                                                                            <ArrowUpRight class="size-3.5 text-blue-300" />
                                                                        </Show>
                                                                        <span class="font-mono text-[13px] font-semibold text-foreground">
                                                                            {mine() ? "−" : "+"}{formatMesh(Number(m.transfer?.amountMicros) || 0)}
                                                                            <span class="ml-1 text-[9.5px] font-medium text-amber-300">MESH</span>
                                                                        </span>
                                                                    </div>
                                                                    <Show when={m.transfer?.memo}>
                                                                        <div class="mt-0.5 truncate text-[10.5px] text-foreground/80">{m.transfer.memo}</div>
                                                                    </Show>
                                                                    <div class="mt-0.5 font-mono text-[8.5px] text-muted-foreground/80">
                                                                        {mine() ? "Sent" : "Received"}{m.transfer?.txId ? " · " + (m.transfer.chain === "solana" ? "solana " : "") + m.transfer.txId : ""}
                                                                    </div>
                                                                </div>
                                                            </Show>
                                                            <div class={"flex items-center gap-1 text-[9px] text-muted-foreground/80 " + (mine() ? "justify-end" : "")}>
                                                                <span>{fmtTime(m.createdAt)}</span>
                                                                <Show when={mine()}>
                                                                    <span>{statusLabel(m)}</span>
                                                                    <Show when={m.status === "pending" || m.status === "sending"}>
                                                                        <Show when={m.status === "sending"} fallback={
                                                                            <button type="button" class="inline-flex items-center gap-0.5 text-amber-300 hover:underline" onClick={() => void retry(m)}>
                                                                                <Clock class="size-2.5" /> retry
                                                                            </button>
                                                                        }>
                                                                            <LoaderCircle class="size-2.5 animate-spin" />
                                                                        </Show>
                                                                    </Show>
                                                                    <Show when={m.status === "delivered" || m.status === "sent"}>
                                                                        <CheckCheck class="size-2.5 text-sky-300/80" />
                                                                    </Show>
                                                                </Show>
                                                                <Show when={!mine() && !activeIsAgent()}>
                                                                    <button type="button" class="grid size-4 place-items-center rounded text-muted-foreground/50 hover:text-red-300" title="Delete message" aria-label="Delete message" onClick={() => deleteMessage(m.id)}>
                                                                        <X class="size-2.5" />
                                                                    </button>
                                                                </Show>
                                                            </div>
                                                            <Show when={m.error}>
                                                                <div class="flex items-center gap-1 text-[9.5px] text-red-300"><CircleAlert class="size-2.5" /> {m.error}</div>
                                                            </Show>
                                                        </div>
                                                    </div>
                                                );
                                            }}
                                        </For>
                                    </Show>
                                </div>

                                <div class="border-t border-border bg-card px-2.5 py-2">
                                    <Show when={transferOpen() && chat().kind !== "self" && !agent()}>
                                        <div class="mb-2 rounded-xl border border-amber-500/30 bg-amber-500/[0.05] p-2">
                                            <div class="mb-1.5 flex items-center gap-1.5 text-[10.5px] text-amber-100">
                                                <Coins class="size-3.5 text-amber-300" />
                                                <span class="min-w-0 flex-1">Send MESH · available <span class="font-mono">{formatMesh(timeAvailableMicros())}</span></span>
                                                <button type="button" class="rounded p-0.5 text-muted-foreground hover:text-foreground" aria-label="Close send MESH" onClick={() => setTransferOpen(false)}>
                                                    <X class="size-3" />
                                                </button>
                                            </div>
                                            <div class="grid grid-cols-[96px_minmax(0,1fr)] gap-1.5">
                                                <input class="h-8 rounded-md border border-border bg-background/70 px-2 font-mono text-[11px] text-foreground" value={transferAmount()} onInput={(e) => setTransferAmount(e.currentTarget.value)} aria-label="MESH amount to send" inputmode="decimal" placeholder="Amount" spellcheck={false} />
                                                <input class="h-8 min-w-0 rounded-md border border-border bg-background/70 px-2 text-[11px] text-foreground" value={transferNote()} onInput={(e) => setTransferNote(e.currentTarget.value)} aria-label="Transfer note" placeholder="Note (optional)" maxLength={200} spellcheck={false} />
                                            </div>
                                            <div class="mt-1.5 flex items-center gap-2">
                                                <PrivilegedButton size="sm" class="h-7 text-[10.5px]" action={"sending " + (transferAmount().trim() || "MESH") + " MESH to " + chatTitle(chat())} disabled={transferBusy() || !transferAmount().trim() || S.mesh?.status !== "connected"} onClick={() => void submitTransfer()}>
                                                    <Show when={transferBusy()} fallback={<Send class="size-3" />}>
                                                        <LoaderCircle class="size-3 animate-spin" />
                                                    </Show>
                                                    {transferBusy() ? "Sending…" : "Send MESH"}
                                                </PrivilegedButton>
                                                <span class="text-[9.5px] text-muted-foreground">
                                                    {S.mesh?.status === "connected" ? "Sends on-chain to recipient wallet" : "Mesh offline"}
                                                </span>
                                            </div>
                                        </div>
                                    </Show>
                                    <div class="flex items-end gap-1.5">
                                        <Show when={chat().kind !== "self" && !agent()}>
                                            <Button variant={transferOpen() ? "default" : "ghost"} size="icon-sm" title="Send MESH balance" aria-label="Send MESH balance" aria-pressed={transferOpen()} class="mb-0.5 shrink-0" onClick={() => setTransferOpen((v) => !v)}>
                                                <Coins class="size-4" />
                                            </Button>
                                        </Show>
                                        <textarea
                                            ref={inputEl}
                                            class="thin-scroll max-h-24 min-h-9 min-w-0 flex-1 resize-none rounded-md border border-border bg-background/65 px-2.5 py-2 text-[12px] text-foreground outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/40"
                                            rows={1}
                                            aria-label={chat().kind === "self" ? "Write a note to yourself" : agent() ? "Quick reply to the Assistant" : "Quick reply"}
                                            value={draft()}
                                            onInput={(e) => {
                                                setDraft(e.currentTarget.value);
                                                const el = e.currentTarget;
                                                el.style.height = "auto";
                                                el.style.height = Math.min(96, el.scrollHeight) + "px";
                                            }}
                                            onKeyDown={onComposerKey}
                                            placeholder={chat().kind === "self" ? "Write a note…" : "Quick reply…"}
                                        />
                                        <Button size="sm" class="mb-0.5 h-9 shrink-0" aria-label="Send message" disabled={sending() || !draft().trim()} onClick={() => void sendDraft()}>
                                            <Show when={sending()} fallback={<Send class="size-3.5" />}>
                                                <LoaderCircle class="size-3.5 animate-spin" />
                                            </Show>
                                        </Button>
                                    </div>
                                </div>
                            </div>
                        );
                    }}
                </Show>

                <div class="pointer-events-auto flex max-w-[calc(100vw-1.5rem)] items-center gap-2 overflow-x-auto pt-1 pb-0.5">
                    <button
                        type="button"
                        class="chatheads-bubble"
                        title="Open Chats"
                        aria-label={"Open Chats" + (unreadChatCount() > 0 ? " · " + unreadChatCount() + " unread" : "")}
                        onClick={() => { setChatHeadChatId(null); openChat(null); }}
                    >
                        <MessageSquare class="size-4" />
                        <Show when={unreadChatCount() > 0}>
                            <span class="vision-head-badge">{unreadChatCount() > 99 ? "99+" : unreadChatCount()}</span>
                        </Show>
                    </button>
                    <For each={heads()}>
                        {(chat) => {
                            const dev = () => chat.deviceId ? (S.devices || []).find((d) => d.id === chat.deviceId) : null;
                            const online = () => chat.kind === "self" || dev()?.state === "Online";
                            const agent = () => chat.kind !== "self" && (isAssistantId(chat.deviceId) || dev()?.source === "agent" || dev()?.kind === "agent");
                            const unread = () => Number(chat.unread || 0);
                            const last = () => lastMessageFor(chat.id);
                            const active = () => chatHeadChatId() === chat.id;
                            return (
                                <button
                                    type="button"
                                    class={"chatheads-bubble" + (active() ? " is-open" : "")}
                                    style={{ background: chat.color ? "linear-gradient(145deg, " + chat.color + ", #0f1a24)" : undefined }}
                                    title={chatTitle(chat) + (unread() > 0 ? " · " + unread() + " unread" : "") + (last() ? " · " + messagePreview(last()) : "")}
                                    aria-label={"Open chat with " + chatTitle(chat) + (unread() > 0 ? ", " + unread() + " unread" : "")}
                                    aria-expanded={active()}
                                    onClick={() => toggleChat(chat.id)}
                                >
                                    <Show when={agent()} fallback={<span class="text-[12px] font-semibold text-white">{initialOf(chatTitle(chat))}</span>}>
                                        <Bot class="size-4" />
                                    </Show>
                                    <Show when={chat.kind !== "self"}>
                                        <span class={"absolute -right-0 -bottom-0 size-2.5 rounded-full border-2 border-[#0b1119] " + (online() ? "bg-emerald-400" : "bg-zinc-500")} />
                                    </Show>
                                    <Show when={unread() > 0}>
                                        <span class="vision-head-badge">{unread() > 9 ? "9+" : unread()}</span>
                                    </Show>
                                </button>
                            );
                        }}
                    </For>
                </div>
            </div>
        </Show>
    );
}
