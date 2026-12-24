import { For, Show, createSignal, createMemo } from "solid-js";
import { S, save } from "@/lib/store";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { QrCode } from "@/components/QrCode";
import { PrivilegedButton } from "@/components/PrivilegedButton";
import { PageHeader, CardBox, EmptyState, CopyChip, inputCls, textareaCls, labelCls, TimeAgo, HelpPopover } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
    addContact, removeContact, parseVCards, parseContactsCsv, parsePastedContact,
    importFromDevicePicker, importContactsFromImage, businessCardTextExtractionSupported,
    contactShareValue, contactToVCard, formatContactsCsv, myContactCard, contactInitials,
    contactEndpoints, addContactEndpoint, removeContactEndpoint, signedMyContactCard,
} from "@/lib/contacts";
import { publishMyReachRecord } from "@/lib/mesh-overlay";
import { startGoogleContactsImport } from "@/lib/google-contacts";
import { addMeshContact, removeMeshContact, meshContactCard } from "@/lib/tor-mesh";
import { openChatWithDevice } from "@/lib/chat";
import { syncRelayPeers } from "@/lib/relay";
import { removeDevice } from "@/lib/devices";
import { nfcWrite, nfcSupported } from "@/lib/nfc";
import { copyText, shareContent, downloadFile, bytes } from "@/lib/core";
import { toast } from "@/lib/toast";
import { go, openInvite } from "@/lib/ui";
import {
    Users, UserPlus, Search, QrCode as QrIcon, Share2, Nfc, Upload, Download, Trash2,
    MessageSquare, Fingerprint, ShieldCheck, Smartphone, Mail, Phone, Building2, StickyNote,
    Contact, Bot, CheckCircle2, CircleAlert, LoaderCircle, FileDown, Image as ImageIcon,
    Globe, Link2, Plus, X,
} from "lucide-solid";

function buildContacts() {
    const out = [];
    const seen = new Set();
    const push = (c) => {
        const key = [c.deviceId, c.nodeId, c.onion, (c.email || "").toLowerCase(), (c.phone || "").replace(/[^\d+]/g, "")].filter(Boolean)[0] || c.id;
        if (!key || seen.has(key))
            return;
        seen.add(key);
        out.push(c);
    };
    for (const c of S.contacts || []) {
        push({
            ...c,
            listId: c.id,
            category: "contact",
            deviceId: c.deviceId || c.nodeId || "",
        });
    }
    for (const m of S.mesh.contacts || []) {
        const nodeId = m.nodeId || m.id;
        push({
            ...m,
            id: m.id || nodeId,
            listId: m.id || nodeId,
            name: m.name || nodeId,
            deviceId: nodeId,
            nodeId,
            category: "mesh",
        });
    }
    for (const d of S.devices || []) {
        if (!d.id)
            continue;
        push({
            id: "dev:" + d.id,
            listId: "dev:" + d.id,
            deviceId: d.id,
            nodeId: d.id,
            name: d.name || d.id,
            pub: d.pub || "",
            e2ePub: d.e2ePub || "",
            kind: d.kind || "human",
            platform: d.platform || "",
            fingerprint: d.fingerprint || null,
            category: "device",
            device: true,
            source: "device",
        });
    }
    return out.sort((a, b) => {
        const aa = a.kind === "agent" ? 0 : 1;
        const bb = b.kind === "agent" ? 0 : 1;
        return aa - bb || String(a.name || "").localeCompare(String(b.name || ""));
    });
}
function deviceForContact(c) {
    const id = c.deviceId || c.nodeId || c.id;
    return (S.devices || []).find((d) => d.id === id || d.id === c.deviceId || d.id === c.nodeId) || null;
}
function avatarColor(seed) {
    const palette = ["#3b82f6", "#8b5cf6", "#059669", "#d97706", "#db2777", "#0891b2", "#dc2626"];
    let h = 0;
    for (const ch of String(seed || "")) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return palette[h % palette.length];
}
function shortKey(value, n = 26) {
    const s = String(value || "");
    return s.length > n ? s.slice(0, n) + "…" : s;
}

export function ContactsView() {
    const [query, setQuery] = createSignal("");
    const [selectedId, setSelectedId] = createSignal(S.ui.activeContactId || "");
    const [addOpen, setAddOpen] = createSignal(false);
    const [addBusy, setAddBusy] = createSignal(false);
    const [addName, setAddName] = createSignal("");
    const [addEmail, setAddEmail] = createSignal("");
    const [addPhone, setAddPhone] = createSignal("");
    const [addOrg, setAddOrg] = createSignal("");
    const [addTitle, setAddTitle] = createSignal("");
    const [addNote, setAddNote] = createSignal("");
    const [addPaste, setAddPaste] = createSignal("");
    const [share, setShare] = createSignal(null);
    const [googleBusy, setGoogleBusy] = createSignal(false);
    const [shareNfcBusy, setShareNfcBusy] = createSignal(false);
    const [reachBusy, setReachBusy] = createSignal(false);
    const [epKind, setEpKind] = createSignal("email");
    const [epValue, setEpValue] = createSignal("");
    const [epReach, setEpReach] = createSignal("shared");
    let fileInput;
    let photoInput;

    const contacts = createMemo(() => buildContacts());
    const filtered = createMemo(() => {
        const q = query().trim().toLowerCase();
        if (!q)
            return contacts();
        return contacts().filter((c) =>
            [c.name, c.email, c.phone, c.org, c.title, c.note, c.deviceId, c.onion]
                .some((v) => String(v || "").toLowerCase().includes(q))
        );
    });
    const selected = createMemo(() => contacts().find((c) => c.listId === selectedId() || c.id === selectedId()) || null);
    const onlineCount = () => (S.devices || []).filter((d) => d.state === "Online").length;
    const fpBadge = () => {
        const v = S.device?.fpVerifiedAt || S.fingerprint?.sessionVerified;
        return v ? "fingerprint verified" : "device key";
    };

    function select(c) {
        setSelectedId(c.listId);
        S.ui.activeContactId = c.listId;
        save();
    }
    function openCardShare(title, value, extra = {}) {
        setShare({ title, value, ...extra });
    }
    async function shareMyCard() {
        let card = { ...myContactCard(), e2ePub: S.device?.e2ePub || "", fingerprint: { verified: !!S.device?.fpVerifiedAt, userId: S.device?.fpUserId || "" } };
        try {
            card = await signedMyContactCard({ e2ePub: S.device?.e2ePub || "", fingerprint: { verified: !!S.device?.fpVerifiedAt, userId: S.device?.fpUserId || "" } });
        }
        catch { /* unsigned fallback keeps sharing usable before keys exist */ }
        openCardShare("My Vision contact card", JSON.stringify(card), { kind: "my-card" });
    }
    async function publishReach() {
        if (reachBusy())
            return;
        setReachBusy(true);
        try {
            const { record } = await publishMyReachRecord({ ttl: 3600 });
            toast("Published signed reach record for " + record.name, "ok");
        }
        catch (e) {
            toast(e && e.message ? e.message : String(e), "err");
        }
        finally {
            setReachBusy(false);
        }
    }
    function submitEndpoint(id) {
        try {
            addContactEndpoint(id, { kind: epKind(), value: epValue(), reach: epReach() });
            setEpValue("");
            toast("Endpoint added", "ok");
        }
        catch (e) {
            toast(e && e.message ? e.message : String(e), "err");
        }
    }
    function removeEndpoint(id, ep) {
        try {
            if (removeContactEndpoint(id, ep))
                toast("Endpoint removed", "ok");
        }
        catch (e) {
            toast(e && e.message ? e.message : String(e), "err");
        }
    }
    function shareMeshCard() {
        const card = meshContactCard();
        openCardShare("My mesh contact card", JSON.stringify(card), { kind: "mesh-card" });
    }
    function shareContact(c) {
        let value;
        if (c.mesh || c.onion) {
            value = contactShareValue(c);
        }
        else {
            const card = {
                v: 1,
                kind: c.kind || "human",
                name: c.name || "",
                email: c.email || "",
                phone: c.phone || "",
                org: c.org || "",
                title: c.title || "",
                note: c.note || "",
                deviceId: c.deviceId || "",
                nodeId: c.nodeId || c.deviceId || "",
                pub: c.pub || "",
                e2ePub: c.e2ePub || "",
                onion: c.onion || "",
                token: c.token || "",
                endpoints: contactEndpoints(c, { all: true }).filter((ep) => ep.reach !== "private"),
            };
            value = JSON.stringify(card);
        }
        openCardShare(c.name + " · contact card", value, { kind: "contact", contact: c });
    }
    async function shareNative() {
        const s = share();
        if (!s)
            return;
        try {
            const res = await shareContent({ title: s.title, text: s.value, copiedLabel: "Contact card copied" });
            if (res.cancelled)
                return;
        }
        catch (e) {
            toast(e && e.message ? e.message : String(e), "err");
        }
    }
    async function writeNfc() {
        const s = share();
        if (!s)
            return;
        setShareNfcBusy(true);
        try {
            const res = await nfcWrite({ text: s.value, title: s.title, url: /^https?:\/\//i.test(s.value) ? s.value : "" });
            if (res.ok)
                toast("Tap an NFC tag to write this card", "ok");
            else
                toast(res.error || "NFC is unavailable", "warn");
        }
        finally {
            setShareNfcBusy(false);
        }
    }
    async function chatWith(c) {
        const dev = deviceForContact(c);
        const id = c.deviceId || c.nodeId || c.id;
        if (!id) {
            toast("This contact has no device or mesh id yet", "warn");
            return;
        }
        if (!dev) {
            if (!c.e2ePub) {
                toast("Re-share this contact's card with its encryption key to start an encrypted chat", "warn");
                return;
            }
            S.devices = [...(S.devices || []), {
                id,
                name: c.name || id,
                pub: c.pub || "",
                e2ePub: c.e2ePub || "",
                kind: c.kind || "human",
                source: "contact",
                transport: "mesh-relay",
                state: "Offline",
                addedAt: Date.now(),
                lastSeen: 0,
            }];
            save();
            syncRelayPeers();
        }
        openChatWithDevice(id);
        go("chats");
    }
    function saveAdd() {
        if (addBusy())
            return;
        setAddBusy(true);
        try {
            let added = 0;
            const paste = addPaste().trim();
            if (paste) {
                if (paste.includes("BEGIN:VCARD")) {
                    for (const c of parseVCards(paste)) {
                        addContact(c, { source: "paste" });
                        added++;
                    }
                }
                else if (paste.startsWith("{") || paste.startsWith("[")) {
                    let parsed = null;
                    try { parsed = JSON.parse(paste); } catch { parsed = null; }
                    const arr = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
                    for (const raw of arr) {
                        if (!raw || typeof raw !== "object")
                            continue;
                        if (raw.onion && raw.token) {
                            try {
                                addMeshContact(JSON.stringify(raw));
                                added++;
                                continue;
                            }
                            catch { /* fall through to personal contact */ }
                        }
                        const c = {
                            name: raw.name || raw.displayName || raw.fullName || raw.email || raw.phone || "Contact",
                            email: raw.email || (Array.isArray(raw.emails) ? raw.emails[0] : "") || "",
                            phone: raw.phone || (Array.isArray(raw.phones) ? raw.phones[0] : "") || "",
                            org: raw.org || raw.organization || "",
                            title: raw.title || raw.jobTitle || "",
                            note: raw.note || "",
                            deviceId: raw.deviceId || "",
                            nodeId: raw.nodeId || raw.deviceId || "",
                            pub: raw.pub || "",
                            e2ePub: raw.e2ePub || "",
                            kind: raw.kind || "human",
                            onion: raw.onion || "",
                            token: raw.token || "",
                        };
                        addContact(c, { source: raw.source || "card" });
                        added++;
                    }
                    if (!arr.length) {
                        for (const c of parsePastedContact(paste)) {
                            addContact(c, { source: "paste" });
                            added++;
                        }
                    }
                }
                else {
                    for (const c of parsePastedContact(paste)) {
                        addContact(c, { source: "paste" });
                        added++;
                    }
                }
            }
            if (addName().trim() || addEmail().trim() || addPhone().trim()) {
                addContact({
                    name: addName().trim() || addEmail().trim() || addPhone().trim(),
                    email: addEmail().trim(),
                    phone: addPhone().trim(),
                    org: addOrg().trim(),
                    title: addTitle().trim(),
                    note: addNote().trim(),
                    source: "manual",
                }, { source: "manual" });
                added++;
            }
            if (!added) {
                toast("Add a name, email, phone or paste a contact card", "warn");
                return;
            }
            toast("Added " + added + " contact" + (added === 1 ? "" : "s"), "ok");
            setAddName("");
            setAddEmail("");
            setAddPhone("");
            setAddOrg("");
            setAddTitle("");
            setAddNote("");
            setAddPaste("");
            setAddOpen(false);
        }
        catch (e) {
            toast(e && e.message ? e.message : String(e), "err");
        }
        finally {
            setAddBusy(false);
        }
    }
    async function onImportFile(e) {
        const input = e.currentTarget;
        const file = filesFirst(input.files);
        input.value = "";
        if (!file)
            return;
        try {
            const text = await file.text();
            let list = [];
            if (/BEGIN:VCARD/i.test(text))
                list = parseVCards(text);
            else if (/^\s*[[{]/.test(text)) {
                const parsed = JSON.parse(text);
                const arr = Array.isArray(parsed) ? parsed : [parsed];
                for (const raw of arr) {
                    if (raw && typeof raw === "object") {
                        if (raw.onion && raw.token) {
                            try { addMeshContact(JSON.stringify(raw)); continue; }
                            catch { /* fall through */ }
                        }
                        list.push(raw);
                    }
                }
            }
            else {
                const csv = parseContactsCsv(text);
                list = csv.length ? csv : parsePastedContact(text);
            }
            let added = 0;
            for (const c of list) {
                if (!c || typeof c !== "object")
                    continue;
                if (c.onion && c.token) {
                    try { addMeshContact(JSON.stringify(c)); added++; continue; }
                    catch { /* fall through */ }
                }
                addContact({ ...c, source: c.source || "import" }, { source: "import" });
                added++;
            }
            toast(added ? "Imported " + added + " contact" + (added === 1 ? "" : "s") : "No contacts found in that file", added ? "ok" : "warn");
        }
        catch (err) {
            toast("Import failed: " + (err && err.message ? err.message : String(err)), "err");
        }
    }
    async function pickDeviceContacts() {
        try {
            const n = await importFromDevicePicker();
            toast(n ? "Added " + n + " contact" + (n === 1 ? "" : "s") : "No contacts selected", n ? "ok" : "info");
        }
        catch (e) {
            toast(e && e.message ? e.message : String(e), "err");
        }
    }
    async function importGoogleContacts() {
        if (googleBusy())
            return;
        setGoogleBusy(true);
        try {
            await startGoogleContactsImport();
        }
        catch (e) {
            toast(e && e.message ? e.message : String(e), "err");
        }
        finally {
            setGoogleBusy(false);
        }
    }
    async function onPhotoFile(e) {
        const input = e.currentTarget;
        const file = filesFirst(input.files);
        input.value = "";
        if (!file)
            return;
        try {
            const n = await importContactsFromImage(file);
            toast("Added " + n + " contact" + (n === 1 ? "" : "s") + " from photo", "ok");
        }
        catch (err) {
            toast(err && err.message ? err.message : String(err), "err");
        }
    }
    function exportContacts(kind) {
        const list = contacts().filter((c) => c.category !== "mesh");
        if (!list.length) {
            toast("No personal contacts to export", "warn");
            return;
        }
        if (kind === "csv") {
            downloadFile("lenslite-contacts.csv", formatContactsCsv(list), "text/csv");
            toast("Exported " + list.length + " contact" + (list.length === 1 ? "" : "s") + " as CSV", "ok");
        }
        else {
            downloadFile("lenslite-contacts.vcf", list.map(contactToVCard).join("\r\n"), "text/vcard");
            toast("Exported " + list.length + " contact" + (list.length === 1 ? "" : "s") + " as vCard", "ok");
        }
    }
    async function removeSelected(c) {
        try {
            if (c.category === "contact" || c.category === "mesh" && c.source === "assistant") {
                removeContact(c.id);
                if (c.category === "mesh")
                    removeMeshContact(c.id);
                setSelectedId("");
                toast("Contact removed", "ok");
            }
            else if (c.category === "mesh") {
                removeMeshContact(c.id);
                setSelectedId("");
                toast("Mesh contact removed", "ok");
            }
            else if (c.category === "device") {
                removeDevice(c.deviceId || c.deviceId);
                setSelectedId("");
                toast("Trusted device removed", "ok");
            }
        }
        catch (e) {
            toast(e && e.message ? e.message : String(e), "err");
        }
    }
    function filesFirst(list) {
        return list && list.length ? list[0] : null;
    }

    return (
        <div class="mx-auto w-full max-w-[1400px] px-4 py-5 lg:px-6">
            <PageHeader
                title="Contacts"
                sub="One address book for personal contacts, mesh peers and trusted devices."
                actions={
                    <>
                        <Button variant="outline" size="sm" onClick={() => setAddOpen(true)}><UserPlus class="size-3.5" /> Add contact</Button>
                        <Button variant="outline" size="sm" onClick={() => fileInput?.click()}><Upload class="size-3.5" /> Import</Button>
                        <Button variant="outline" size="sm" onClick={shareMyCard}><QrIcon class="size-3.5" /> Share card</Button>
                        <Button size="sm" onClick={() => openInvite("invite")}><QrIcon class="size-3.5" /> Invite device</Button>
                    </>
                }
            />
            <input ref={fileInput} type="file" class="hidden" accept=".vcf,.vcs,.csv,.json,.txt,text/*" onChange={(e) => void onImportFile(e)} />
            <input ref={photoInput} type="file" class="hidden" accept="image/*" onChange={(e) => void onPhotoFile(e)} />

            <div class="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card px-3.5 py-3">
                <span class="grid size-9 shrink-0 place-items-center rounded-full text-[13px] font-semibold text-white" style={{ background: "#2563eb" }}>
                    {contactInitials(S.device?.name || "Me")}
                </span>
                <div class="min-w-0 flex-1">
                    <div class="flex flex-wrap items-center gap-1.5">
                        <span class="text-[12.5px] font-medium text-foreground">{S.device?.name || "This device"}</span>
                        <Badge variant="outline" class="gap-1 border-amber-500/35 bg-amber-500/[0.08] text-[9.5px] text-amber-200">
                            <Fingerprint class="size-2.5" /> {fpBadge()}
                        </Badge>
                        <Badge variant="outline" class="gap-1 border-emerald-500/30 bg-emerald-500/10 text-[9.5px] text-emerald-200">
                            <ShieldCheck class="size-2.5" /> {onlineCount()} connected
                        </Badge>
                    </div>
                    <div class="mt-0.5 flex flex-wrap items-center gap-2 text-[10.5px] text-muted-foreground">
                        <CopyChip text={S.device?.id || ""} display={shortKey(S.device?.id || "device id", 22)} />
                        <span class="font-mono">{shortKey(S.device?.e2ePub || "E2E key pending", 20)}</span>
                    </div>
                </div>
                <div class="flex flex-wrap items-center gap-1.5">
                    <Button variant="outline" size="sm" onClick={shareMyCard}><Share2 class="size-3.5" /> Share card</Button>
                    <Button variant="outline" size="sm" onClick={shareMeshCard}><QrIcon class="size-3.5" /> Mesh card</Button>
                    <Button variant="outline" size="sm" disabled={reachBusy()} onClick={() => void publishReach()} title="Publish signed leased/fixed endpoints to the connected reach directory">
                        <Show when={reachBusy()} fallback={<Globe class="size-3.5" />}><LoaderCircle class="size-3.5 animate-spin" /></Show>
                        Publish reach
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => fileInput?.click()}><FileDown class="size-3.5" /> Import file</Button>
                </div>
            </div>

            <div class="grid gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
                <CardBox class="min-w-0" bodyClass="p-0">
                    <div class="flex flex-wrap items-center gap-2 border-b border-border p-3">
                        <div class="relative min-w-[200px] flex-1">
                            <Search class="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground/70" />
                            <input class={inputCls + " h-8 pl-8"} value={query()} onInput={(e) => setQuery(e.currentTarget.value)} placeholder="Search contacts, devices, mesh peers…" aria-label="Search contacts, devices and mesh peers" autocomplete="off" />
                        </div>
                        <span class="text-[11px] text-muted-foreground">{filtered().length} contact{filtered().length === 1 ? "" : "s"}</span>
                        <Button variant="outline" size="sm" class="h-8" onClick={() => void pickDeviceContacts()} title="Import from your phone or browser contacts picker">
                            <Smartphone class="size-3.5" /> Device contacts
                        </Button>
                        <Button variant="outline" size="sm" class="h-8" disabled={googleBusy()} onClick={() => void importGoogleContacts()} title="Import directly from Google Contacts; the access token stays in memory and is revoked after import">
                            <Show when={googleBusy()} fallback={<Globe class="size-3.5" />}><LoaderCircle class="size-3.5 animate-spin" /></Show>
                            Google Contacts
                        </Button>
                        <Show when={businessCardTextExtractionSupported()}>
                            <Button variant="outline" size="sm" class="h-8" onClick={() => photoInput?.click()}>
                                <ImageIcon class="size-3.5" /> Photo card
                            </Button>
                        </Show>
                        <Button variant="ghost" size="sm" class="h-8" onClick={() => exportContacts("vcf")}>
                            <Download class="size-3.5" /> vCard
                        </Button>
                        <Button variant="ghost" size="sm" class="h-8" onClick={() => exportContacts("csv")}>
                            <Download class="size-3.5" /> CSV
                        </Button>
                    </div>
                    <div class="thin-scroll max-h-[calc(100dvh-330px)] overflow-y-auto">
                        <Show when={filtered().length} fallback={
                            <div class="p-6">
                                <EmptyState icon={Users} title="No contacts match" body="Add a contact manually, paste a Vision card, connect Google Contacts, or import vCard/CSV from Gmail, Google Contacts or Outlook.">
                                    <Button size="sm" onClick={() => setAddOpen(true)}><UserPlus class="size-3.5" /> Add contact</Button>
                                    <Button size="sm" variant="outline" onClick={() => fileInput?.click()}><Upload class="size-3.5" /> Import file</Button>
                                    <Button size="sm" variant="outline" disabled={googleBusy()} onClick={() => void importGoogleContacts()}><Globe class="size-3.5" /> Google Contacts</Button>
                                </EmptyState>
                            </div>
                        }>
                            <For each={filtered()}>
                                {(c) => {
                                    const dev = () => deviceForContact(c);
                                    const online = () => dev()?.state === "Online";
                                    const active = () => selectedId() === c.listId || selectedId() === c.id;
                                    return (
                                        <button
                                            type="button"
                                            class={"flex w-full items-center gap-2.5 border-b border-border/50 px-3.5 py-2.5 text-left transition last:border-0 " + (active() ? "bg-secondary/60" : "hover:bg-secondary/35")}
                                            onClick={() => select(c)}
                                        >
                                            <span class="relative">
                                                <span class="grid size-9 shrink-0 place-items-center rounded-full text-[12px] font-semibold text-white" style={{ background: c.kind === "agent" ? "#6366f1" : avatarColor(c.name || c.listId) }}>
                                                    <Show when={c.kind === "agent"} fallback={contactInitials(c.name)}>
                                                        <Bot class="size-4" />
                                                    </Show>
                                                </span>
                                                <Show when={dev()}>
                                                    <span class={"absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-card " + (online() ? "bg-emerald-400" : "bg-zinc-500")} />
                                                </Show>
                                            </span>
                                            <span class="min-w-0 flex-1">
                                                <span class="flex flex-wrap items-center gap-1.5">
                                                    <span class="truncate text-[12.5px] font-medium text-foreground">{c.name}</span>
                                                    <Show when={c.kind === "agent"}>
                                                        <Badge variant="outline" class="border-indigo-500/30 bg-indigo-500/10 text-[9px] text-indigo-200">Assistant</Badge>
                                                    </Show>
                                                    <Show when={c.category === "mesh"}>
                                                        <Badge variant="outline" class="border-sky-500/30 bg-sky-500/10 text-[9px] text-sky-200">mesh</Badge>
                                                    </Show>
                                                    <Show when={c.category === "device"}>
                                                        <Badge variant="outline" class="border-emerald-500/30 bg-emerald-500/10 text-[9px] text-emerald-200">trusted device</Badge>
                                                    </Show>
                                                    <Show when={c.source === "assistant"}>
                                                        <Badge variant="outline" class="border-amber-500/30 bg-amber-500/10 text-[9px] text-amber-200">in-browser</Badge>
                                                    </Show>
                                                </span>
                                                <span class="mt-0.5 block truncate text-[11px] text-muted-foreground">
                                                    {c.org || c.title || c.email || c.phone || (c.mesh ? "Tor mesh contact" : c.deviceId ? "Device " + String(c.deviceId).slice(0, 18) + "…" : "Contact")}
                                                </span>
                                            </span>
                                            <Show when={dev()}>
                                                <span class={"shrink-0 text-[10px] " + (online() ? "text-emerald-300" : "text-muted-foreground")}>{online() ? "Online" : "Offline"}</span>
                                            </Show>
                                        </button>
                                    );
                                }}
                            </For>
                        </Show>
                    </div>
                </CardBox>

                <div class="min-w-0">
                    <Show when={selected()} fallback={
                        <CardBox class="h-full" bodyClass="p-5">
                            <EmptyState icon={Contact} title="Select a contact" body="Pick a contact to see their details, start an encrypted chat, share their card or manage the connection. Use Add contact or Import to bring in Gmail/CSV/vCard contacts." />
                        </CardBox>
                    }>
                        {(c) => {
                            const dev = () => deviceForContact(c());
                            const online = () => dev()?.state === "Online";
                            const canChat = () => !!(c().deviceId || c().nodeId) && (!!dev() || !!c().e2ePub || c().kind === "agent");
                            const endpoints = () => contactEndpoints(c(), { all: true });
                            const canEditEndpoints = () => c().category === "contact" && !!c().listId;
                            return (
                                <div class="space-y-3">
                                    <CardBox bodyClass="p-4">
                                        <div class="flex items-start gap-3">
                                            <span class="grid size-12 shrink-0 place-items-center rounded-full text-[16px] font-semibold text-white" style={{ background: c().kind === "agent" ? "#6366f1" : avatarColor(c().name || c().listId) }}>
                                                <Show when={c().kind === "agent"} fallback={contactInitials(c().name)}>
                                                    <Bot class="size-5" />
                                                </Show>
                                            </span>
                                            <div class="min-w-0 flex-1">
                                                <div class="text-[15px] font-semibold text-foreground">{c().name}</div>
                                                <div class="text-[11.5px] text-muted-foreground">
                                                    {[c().title, c().org].filter(Boolean).join(" · ") || (c().kind === "agent" ? "Built-in browser assistant" : "Vision contact")}
                                                </div>
                                                <div class="mt-1.5 flex flex-wrap items-center gap-1.5">
                                                    <Show when={dev()}>
                                                        <Badge variant="outline" class={"text-[9.5px] " + (online() ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-200" : "border-border text-muted-foreground")}>
                                                            {online() ? "Online" : "Offline"}
                                                        </Badge>
                                                        <span class="text-[10px] text-muted-foreground">{dev()?.transport || "direct"}</span>
                                                    </Show>
                                                    <Show when={c().source === "assistant"}>
                                                        <Badge variant="outline" class="border-amber-500/35 bg-amber-500/[0.08] text-[9.5px] text-amber-200">runs in this tab</Badge>
                                                    </Show>
                                                </div>
                                            </div>
                                        </div>
                                        <div class="mt-3 grid grid-cols-2 gap-1.5">
                                            <Show when={canChat()}>
                                                <Button size="sm" class="h-8" onClick={() => void chatWith(c())}><MessageSquare class="size-3.5" /> Chat</Button>
                                            </Show>
                                            <Button variant="outline" size="sm" class="h-8" onClick={() => shareContact(c())}><QrIcon class="size-3.5" /> Share card</Button>
                                        </div>
                                    </CardBox>
                                    <CardBox title="Details" bodyClass="divide-y divide-border/60">
                                        <Show when={c().email}>
                                            <div class="flex items-center gap-2.5 px-4 py-2.5 text-[11.5px]">
                                                <Mail class="size-3.5 shrink-0 text-muted-foreground" />
                                                <span class="min-w-0 flex-1 truncate text-foreground/85">{c().email}</span>
                                            </div>
                                        </Show>
                                        <Show when={c().phone}>
                                            <div class="flex items-center gap-2.5 px-4 py-2.5 text-[11.5px]">
                                                <Phone class="size-3.5 shrink-0 text-muted-foreground" />
                                                <span class="min-w-0 flex-1 truncate text-foreground/85">{c().phone}</span>
                                            </div>
                                        </Show>
                                        <Show when={c().org || c().title}>
                                            <div class="flex items-center gap-2.5 px-4 py-2.5 text-[11.5px]">
                                                <Building2 class="size-3.5 shrink-0 text-muted-foreground" />
                                                <span class="min-w-0 flex-1 truncate text-foreground/85">{[c().title, c().org].filter(Boolean).join(" · ")}</span>
                                            </div>
                                        </Show>
                                        <Show when={c().note}>
                                            <div class="flex items-start gap-2.5 px-4 py-2.5 text-[11.5px]">
                                                <StickyNote class="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                                                <span class="min-w-0 flex-1 whitespace-pre-wrap text-foreground/85">{c().note}</span>
                                            </div>
                                        </Show>
                                        <Show when={c().deviceId || c().nodeId || c().id}>
                                            <div class="flex items-center gap-2.5 px-4 py-2.5 text-[11.5px]">
                                                <Smartphone class="size-3.5 shrink-0 text-muted-foreground" />
                                                <span class="min-w-0 flex-1 truncate font-mono text-[10.5px] text-foreground/80">{c().deviceId || c().nodeId || c().id}</span>
                                                <CopyChip text={c().deviceId || c().nodeId || c().id} display="copy" />
                                            </div>
                                        </Show>
                                        <Show when={c().e2ePub}>
                                            <div class="px-4 py-2.5">
                                                <div class="mb-1 flex items-center justify-between text-[10px] tracking-wide text-muted-foreground uppercase">
                                                    <span>End-to-end encryption key</span>
                                                    <span class="text-emerald-300">P-256 ECDH</span>
                                                </div>
                                                <div class="truncate font-mono text-[10px] text-foreground/75">{c().e2ePub}</div>
                                            </div>
                                        </Show>
                                        <Show when={c().onion}>
                                            <div class="px-4 py-2.5">
                                                <div class="mb-1 text-[10px] tracking-wide text-muted-foreground uppercase">Tor onion</div>
                                                <div class="break-all font-mono text-[10px] text-foreground/75">{c().onion}</div>
                                            </div>
                                        </Show>
                                        <div class="px-4 py-2.5">
                                            <div class="mb-1.5 flex items-center justify-between text-[10px] tracking-wide text-muted-foreground uppercase">
                                                <span>Endpoints</span>
                                                <span>{endpoints().length} handle{endpoints().length === 1 ? "" : "s"}</span>
                                            </div>
                                            <div class="space-y-1.5">
                                                <For each={endpoints()} fallback={<div class="text-[10.5px] text-muted-foreground">No endpoints yet. Add a fixed handle or a leased reach address.</div>}>
                                                    {(ep) => (
                                                        <div class="flex items-start gap-2 rounded-lg border border-border/70 bg-background/40 px-2.5 py-1.5">
                                                            <Link2 class="mt-0.5 size-3 shrink-0 text-muted-foreground" />
                                                            <div class="min-w-0 flex-1">
                                                                <div class="flex flex-wrap items-center gap-1">
                                                                    <Badge variant="outline" class="text-[9px] uppercase">{ep.kind}</Badge>
                                                                    <Badge variant="outline" class={"text-[9px] " + (ep.handle === "fixed" ? "border-sky-500/30 bg-sky-500/10 text-sky-200" : "border-amber-500/30 bg-amber-500/10 text-amber-200")}>{ep.handle}</Badge>
                                                                    <Badge variant="outline" class="text-[9px]">{ep.reach}</Badge>
                                                                    <Show when={ep.expiresAt}>
                                                                        <span class="text-[9px] text-muted-foreground">lease <TimeAgo ts={ep.expiresAt} /></span>
                                                                    </Show>
                                                                </div>
                                                                <div class="mt-0.5 break-all font-mono text-[10px] text-foreground/80">{ep.value}{ep.port ? ":" + ep.port : ""}</div>
                                                            </div>
                                                            <Show when={canEditEndpoints()}>
                                                                <button type="button" class="mt-0.5 shrink-0 rounded p-0.5 text-muted-foreground hover:text-destructive" aria-label={"Remove " + ep.kind + " endpoint"} onClick={() => removeEndpoint(c().listId, ep)}>
                                                                    <X class="size-3" />
                                                                </button>
                                                            </Show>
                                                        </div>
                                                    )}
                                                </For>
                                            </div>
                                            <Show when={canEditEndpoints()}>
                                                <div class="mt-2 space-y-1.5 rounded-lg border border-dashed border-border p-2">
                                                    <div class="grid grid-cols-[86px_minmax(0,1fr)] gap-1.5">
                                                        <select class={inputCls + " h-7 px-1.5 text-[10.5px]"} aria-label="Endpoint kind" value={epKind()} onChange={(e) => setEpKind(e.currentTarget.value)}>
                                                            <option value="email">Email</option>
                                                            <option value="phone">Phone</option>
                                                            <option value="ip4">IPv4</option>
                                                            <option value="ip6">IPv6</option>
                                                            <option value="onion">Onion</option>
                                                            <option value="node">Mesh node</option>
                                                            <option value="relay">Relay URL</option>
                                                        </select>
                                                        <input class={inputCls + " h-7 text-[10.5px]"} aria-label="Endpoint value" value={epValue()} onInput={(e) => setEpValue(e.currentTarget.value)} placeholder="alice@example.com or wss://relay.example/ws" onKeyDown={(e) => { if (e.key === "Enter") submitEndpoint(c().listId); }} />
                                                    </div>
                                                    <div class="flex items-center gap-1.5">
                                                        <select class={inputCls + " h-7 min-w-0 flex-1 px-1.5 text-[10.5px]"} aria-label="Endpoint visibility" value={epReach()} onChange={(e) => setEpReach(e.currentTarget.value)}>
                                                            <option value="private">Private — local only</option>
                                                            <option value="shared">Shared — contacts</option>
                                                            <option value="public">Public — reach directory</option>
                                                        </select>
                                                        <Button variant="outline" size="sm" class="h-7 shrink-0 text-[10.5px]" onClick={() => submitEndpoint(c().listId)}>
                                                            <Plus class="size-3" /> Add
                                                        </Button>
                                                    </div>
                                                </div>
                                            </Show>
                                        </div>
                                        <Show when={c().pub}>
                                            <div class="px-4 py-2.5">
                                                <div class="mb-1 text-[10px] tracking-wide text-muted-foreground uppercase">Device signing key</div>
                                                <div class="truncate font-mono text-[10px] text-foreground/75">{c().pub}</div>
                                            </div>
                                        </Show>
                                        <div class="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-[10.5px] text-muted-foreground">
                                            <span>Added <TimeAgo ts={c().addedAt}/></span>
                                            <Show when={c().category === "device" || c().category === "contact" || c().source === "assistant"}>
                                                <PrivilegedButton action={"removing " + (c().name || "this contact")} size="sm" class="h-7 text-[10.5px]" onClick={() => void removeSelected(c())}>
                                                    <Trash2 class="size-3" /> Remove
                                                </PrivilegedButton>
                                            </Show>
                                        </div>
                                    </CardBox>
                                </div>
                            );
                        }}
                    </Show>
                </div>
            </div>

            <Dialog open={addOpen()} onOpenChange={setAddOpen}>
                <DialogContent class="gap-0 overflow-hidden p-0 sm:max-w-[540px]">
                    <div class="border-b border-border px-5 py-4">
                        <DialogTitle class="text-[15px] font-semibold text-foreground">Add contact</DialogTitle>
                        <DialogDescription class="mt-0.5 text-[11.5px] text-muted-foreground">
                            Paste a Vision card, vCard or Gmail contact snippet, or fill in the fields. Cards with mesh keys enable encrypted chat.
                        </DialogDescription>
                    </div>
                    <div class="thin-scroll max-h-[70vh] space-y-3 overflow-y-auto px-5 py-4">
                        <div>
                            <label class={labelCls}>Paste card / text</label>
                            <textarea class={textareaCls + " h-24 resize-none font-mono text-[11px]"} value={addPaste()} onInput={(e) => setAddPaste(e.currentTarget.value)} placeholder={'{"v":1,"name":"…","deviceId":"…","e2ePub":"…"} or BEGIN:VCARD…'} aria-label="Paste contact card, JSON or vCard text" spellcheck={false} />
                        </div>
                        <div class="grid gap-2 sm:grid-cols-2">
                            <div><label class={labelCls}>Name</label><input class={inputCls + " h-8"} aria-label="Contact name" autocomplete="name" value={addName()} onInput={(e) => setAddName(e.currentTarget.value)} placeholder="Ada Lovelace" /></div>
                            <div><label class={labelCls}>Email</label><input class={inputCls + " h-8"} aria-label="Contact email" autocomplete="email" value={addEmail()} onInput={(e) => setAddEmail(e.currentTarget.value)} placeholder="ada@example.com" /></div>
                            <div><label class={labelCls}>Phone</label><input class={inputCls + " h-8"} aria-label="Contact phone" autocomplete="tel" value={addPhone()} onInput={(e) => setAddPhone(e.currentTarget.value)} placeholder="+1 555 0100" /></div>
                            <div><label class={labelCls}>Organization</label><input class={inputCls + " h-8"} aria-label="Contact organization" autocomplete="organization" value={addOrg()} onInput={(e) => setAddOrg(e.currentTarget.value)} placeholder="Analytical Engines" /></div>
                            <div><label class={labelCls}>Title</label><input class={inputCls + " h-8"} aria-label="Contact title" autocomplete="organization-title" value={addTitle()} onInput={(e) => setAddTitle(e.currentTarget.value)} placeholder="Mathematician" /></div>
                            <div><label class={labelCls}>Note</label><input class={inputCls + " h-8"} aria-label="Contact note" value={addNote()} onInput={(e) => setAddNote(e.currentTarget.value)} placeholder="Met at the workshop" /></div>
                        </div>
                        <div class="rounded-lg border border-border bg-background/40 px-3 py-2 text-[10.5px] leading-relaxed text-muted-foreground">
                            Everything is stored locally in this browser's state. Google Contacts import runs directly from this tab with Google OAuth, keeps the access token in memory only and revokes it after importing; CSV/vCard files from Gmail, Google Contacts or Outlook can be imported offline.
                        </div>
                    </div>
                    <div class="flex items-center justify-end gap-2 border-t border-border px-5 py-3">
                        <Button variant="outline" size="sm" onClick={() => setAddOpen(false)}>Cancel</Button>
                        <Button size="sm" disabled={addBusy()} onClick={saveAdd}>
                            <Show when={addBusy()} fallback={<UserPlus class="size-3.5" />}><LoaderCircle class="size-3.5 animate-spin" /></Show>
                            Save contact
                        </Button>
                    </div>
                </DialogContent>
            </Dialog>

            <Show when={share()} keyed>
                {(s) => (
                    <Dialog open={true} onOpenChange={(open) => { if (!open) setShare(null); }}>
                        <DialogContent class="gap-0 overflow-hidden p-0 sm:max-w-[480px]">
                            <div class="border-b border-border px-5 py-4">
                                <DialogTitle class="text-[15px] font-semibold text-foreground">{s.title}</DialogTitle>
                                <DialogDescription class="mt-0.5 text-[11.5px] text-muted-foreground">
                                    Share this card via QR, NFC, the system share sheet or copy/paste. It contains only public contact and encryption keys.
                                </DialogDescription>
                            </div>
                            <div class="thin-scroll max-h-[70vh] space-y-3 overflow-y-auto px-5 py-4">
                                <div class="flex justify-center">
                                    <QrCode value={s.value} size={216} label={s.title} />
                                </div>
                                <textarea class={textareaCls + " h-24 resize-none font-mono text-[10px]"} value={s.value} aria-label="Shareable contact card" readonly spellcheck={false} />
                                <div class="flex flex-wrap gap-1.5">
                                    <Button variant="outline" size="sm" onClick={() => void copyText(s.value, "Contact card copied")}><Share2 class="size-3.5" /> Copy card</Button>
                                    <Button variant="outline" size="sm" onClick={() => void shareNative()}><Share2 class="size-3.5" /> Share…</Button>
                                    <Show when={nfcSupported()}>
                                        <Button variant="outline" size="sm" disabled={shareNfcBusy()} onClick={() => void writeNfc()}>
                                            <Nfc class="size-3.5" /> {shareNfcBusy() ? "Writing…" : "Write NFC"}
                                        </Button>
                                    </Show>
                                    <Show when={s.contact}>
                                        <Button variant="outline" size="sm" onClick={() => {
                                            downloadFile((s.contact.name || "contact").replace(/[^a-z0-9]+/gi, "-") + ".vcf", contactToVCard(s.contact), "text/vcard");
                                            toast("vCard downloaded", "ok");
                                        }}>
                                            <Download class="size-3.5" /> Download vCard
                                        </Button>
                                    </Show>
                                </div>
                                <div class="flex items-start gap-2 rounded-lg border border-border bg-background/40 px-3 py-2 text-[10.5px] leading-relaxed text-muted-foreground">
                                    <ShieldCheck class="mt-0.5 size-3.5 shrink-0 text-emerald-400" />
                                    <span>Only the public signing key and E2E public key are shared. Your private keys stay in IndexedDB and this browser's secure key storage.</span>
                                </div>
                            </div>
                            <div class="flex items-center justify-end border-t border-border px-5 py-3">
                                <Button variant="outline" size="sm" onClick={() => setShare(null)}>Close</Button>
                            </div>
                        </DialogContent>
                    </Dialog>
                )}
            </Show>
        </div>
    );
}
