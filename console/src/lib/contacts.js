/* Local-first address book helpers.
 *
 * Personal contacts live in S.contacts; Tor mesh peers stay in S.mesh.contacts
 * so the existing mesh service discovery code keeps one source of truth.
 * Imports run completely in the browser: direct Google Contacts import via
 * OAuth + People API (see google-contacts.js), vCard (.vcf), CSV exports from
 * Gmail/Google Contacts/Outlook, device contact picker and pasted text/cards.
 */
import { S, save } from "./store";
import { now, uid } from "./core";
import { getOrCreateIdentity } from "./identity";
import { signWithDeviceKey, verifyDeviceSignature } from "./push";
import {
    deriveContactEndpoints,
    endpointKey,
    mergeEndpointLists,
    normalizeEndpoint,
    normalizeEndpointList,
    selectEndpoints,
    signContactCard,
    verifyContactCard,
} from "./mesh-overlay-core";

function clean(value, max = 240) {
    return String(value == null ? "" : value).trim().slice(0, max);
}
/** Re-normalized endpoint list for a contact. Local storage is untrusted, so
 * endpoints are validated again on every read and expired leases are dropped
 * by selectEndpoints when a `now` is supplied. */
export function contactEndpoints(contact, opts = {}) {
    const derived = deriveContactEndpoints(contact);
    const stored = Array.isArray(contact?.endpoints) ? contact.endpoints : [];
    const list = normalizeEndpointList([...stored, ...derived], { strict: false });
    if (opts.all)
        return list;
    return selectEndpoints(list, opts);
}
export function addContactEndpoint(id, input) {
    const c = (S.contacts || []).find((x) => x.id === id);
    if (!c)
        throw new Error("contact not found");
    const ep = normalizeEndpoint(input);
    c.endpoints = mergeEndpointLists(contactEndpoints(c, { all: true }), [ep], { strict: true });
    c.updatedAt = now();
    S.contacts = S.contacts.slice();
    save();
    return ep;
}
export function removeContactEndpoint(id, target) {
    const c = (S.contacts || []).find((x) => x.id === id);
    if (!c)
        return false;
    let key = "";
    try {
        key = typeof target === "string" && target.includes(":") && !target.includes("@") && !/^[a-z0-9]+:\/\//i.test(target)
            ? target
            : endpointKey(target);
    }
    catch {
        key = String(target || "");
    }
    const list = contactEndpoints(c, { all: true });
    const next = list.filter((ep) => endpointKey(ep) !== key);
    if (next.length === list.length)
        return false;
    c.endpoints = next;
    if (c.email && next.every((ep) => !(ep.kind === "email" && ep.value === String(c.email).toLowerCase())))
        c.email = "";
    if (c.phone && next.every((ep) => !(ep.kind === "phone" && ep.value === String(c.phone))))
        c.phone = "";
    if (c.onion && next.every((ep) => !(ep.kind === "onion" && ep.value === String(c.onion).toLowerCase())))
        c.onion = "";
    c.updatedAt = now();
    S.contacts = S.contacts.slice();
    save();
    return true;
}
export function contactInitials(name) {
    const parts = String(name || "?").trim().split(/\s+/).filter(Boolean);
    if (!parts.length)
        return "?";
    if (parts.length === 1)
        return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}
export function personalContacts() {
    return (S.contacts || []).slice().sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
}
export function meshContacts() {
    return (S.mesh.contacts || []).map((c) => ({ ...c, source: "mesh", mesh: true }));
}
export function trustedContacts() {
    return (S.devices || []).map((d) => ({
        id: "dev:" + d.id,
        deviceId: d.id,
        nodeId: d.id,
        name: d.name || d.id,
        pub: d.pub || "",
        e2ePub: d.e2ePub || "",
        kind: d.kind || (d.source === "agent" ? "agent" : "human"),
        platform: d.platform || "",
        online: d.state === "Online",
        state: d.state || "Offline",
        source: "device",
        device: true,
    }));
}
export function allContacts() {
    return [...personalContacts(), ...meshContacts(), ...trustedContacts()];
}
export function contactById(id) {
    return allContacts().find((c) => c.id === id) || null;
}
export function contactDedupeKey(c) {
    return [c.deviceId, c.onion, (c.email || "").toLowerCase(), (c.phone || "").replace(/[^\d+]/g, "")].filter(Boolean)[0] || "";
}
export function addContact(input, opts = {}) {
    const name = clean(input.name, 100) || clean(input.email, 120) || clean(input.phone, 60) || "Contact";
    let endpoints = [];
    try {
        endpoints = normalizeEndpointList([...(Array.isArray(input.endpoints) ? input.endpoints : []), ...deriveContactEndpoints(input)], { strict: false });
    }
    catch {
        endpoints = [];
    }
    const contact = {
        id: uid("ct"),
        name,
        email: clean(input.email, 160),
        phone: clean(input.phone, 80),
        org: clean(input.org, 120),
        title: clean(input.title, 120),
        note: clean(input.note, 800),
        deviceId: clean(input.deviceId, 120),
        nodeId: clean(input.nodeId || input.deviceId, 120),
        pub: clean(input.pub, 400),
        owner: clean(input.owner || input.pub, 400),
        e2ePub: clean(input.e2ePub, 400),
        kind: clean(input.kind || "human", 24),
        onion: clean(input.onion, 120),
        token: clean(input.token, 120),
        relayUrl: clean(input.relayUrl, 400),
        endpoints,
        signature: clean(input.signature, 2048),
        tags: Array.isArray(input.tags) ? input.tags.slice(0, 12).map((t) => clean(t, 32)).filter(Boolean) : [],
        source: clean(input.source || opts.source || "manual", 32),
        addedAt: now(),
        updatedAt: now(),
    };
    const dup = (S.contacts || []).find((c) => {
        if (contact.deviceId && c.deviceId === contact.deviceId)
            return true;
        if (contact.email && String(c.email || "").toLowerCase() === contact.email.toLowerCase())
            return true;
        if (contact.phone && String(c.phone || "").replace(/[^\d+]/g, "") === contact.phone.replace(/[^\d+]/g, ""))
            return true;
        const ckeys = new Set(contactEndpoints(c, { all: true }).map(endpointKey));
        if (contact.endpoints.some((ep) => ckeys.has(endpointKey(ep))))
            return true;
        return false;
    });
    if (dup && opts.merge !== false) {
        for (const key of ["name", "email", "phone", "org", "title", "note", "deviceId", "nodeId", "pub", "owner", "e2ePub", "kind", "onion", "token", "relayUrl", "signature"]) {
            if (contact[key] && !dup[key])
                dup[key] = contact[key];
        }
        dup.endpoints = mergeEndpointLists(contactEndpoints(dup, { all: true }), contact.endpoints, { strict: false });
        dup.tags = Array.from(new Set([...(dup.tags || []), ...contact.tags]));
        dup.updatedAt = now();
        S.contacts = S.contacts.slice();
        save();
        return dup;
    }
    S.contacts = [contact, ...(S.contacts || [])];
    save();
    return contact;
}
export function updateContact(id, patch = {}) {
    const c = (S.contacts || []).find((x) => x.id === id);
    if (!c)
        return null;
    for (const key of ["name", "email", "phone", "org", "title", "note", "deviceId", "nodeId", "pub", "owner", "e2ePub", "kind", "onion", "relayUrl"]) {
        if (patch[key] !== undefined)
            c[key] = clean(patch[key], key === "note" ? 800 : 400);
    }
    if (patch.endpoints !== undefined)
        c.endpoints = normalizeEndpointList(patch.endpoints, { strict: false });
    c.updatedAt = now();
    S.contacts = S.contacts.slice();
    save();
    return c;
}
export function removeContact(id) {
    S.contacts = (S.contacts || []).filter((c) => c.id !== id);
    if (S.ui?.activeContactId === id)
        S.ui.activeContactId = null;
    save();
}
export function safeContactCard(contact) {
    const endpoints = selectEndpoints(contactEndpoints(contact, { all: true }), { reach: ["shared", "public"] });
    return {
        v: 1,
        name: clean(contact.name, 100),
        email: clean(contact.email, 160),
        phone: clean(contact.phone, 80),
        org: clean(contact.org, 120),
        title: clean(contact.title, 120),
        note: clean(contact.note, 800),
        deviceId: clean(contact.deviceId, 120),
        nodeId: clean(contact.nodeId || contact.deviceId, 120),
        pub: clean(contact.pub, 400),
        owner: clean(contact.owner || contact.pub, 400),
        e2ePub: clean(contact.e2ePub, 400),
        kind: clean(contact.kind || "human", 24),
        onion: clean(contact.onion, 120),
        token: clean(contact.token, 120),
        relayUrl: clean(contact.relayUrl, 400),
        endpoints,
        signature: clean(contact.signature, 2048),
    };
}
export function contactCardString(contact) {
    return JSON.stringify(safeContactCard(contact));
}
export function myContactCard() {
    const base = {
        v: 1,
        name: S.device?.name || "Vision device",
        deviceId: S.device?.id || "",
        nodeId: S.mesh?.nodeId || S.device?.id || "",
        pub: S.device?.pub || "",
        owner: S.device?.pub || "",
        e2ePub: S.device?.e2ePub || "",
        kind: "human",
        onion: S.mesh?.onion || "",
        token: S.mesh?.token || "",
        email: "",
        phone: "",
        org: "",
        note: "Vision device contact",
    };
    base.endpoints = selectEndpoints(contactEndpoints({
        ...base,
        endpoints: [
            { kind: "node", value: base.nodeId, reach: "shared", capabilities: ["chat"] },
            ...(base.onion ? [{ kind: "onion", value: base.onion, reach: "public", capabilities: ["chat", "web"] }] : []),
        ],
    }, { all: true }), { reach: ["shared", "public"] });
    return base;
}
/** Sign this device's contact card with its device key. */
export async function signedMyContactCard(extra = {}) {
    const identity = await getOrCreateIdentity();
    const card = { ...myContactCard(), ...extra };
    if (!card.owner)
        card.owner = card.pub || identity.pub;
    return await signContactCard(card, (message) => signWithDeviceKey(identity.key, message));
}
/** Verify an imported contact card; unsigned cards are accepted but flagged. */
export async function verifyImportedContactCard(card) {
    return await verifyContactCard(card, { verifySignature: verifyDeviceSignature });
}
/* ---------------- vCard ---------------- */
function unescapeVCard(value) {
    return String(value || "").replace(/\\n/gi, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\");
}
function escapeVCard(value) {
    return String(value || "").replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/,/g, "\\,").replace(/;/g, "\\;");
}
export function contactToVCard(contact) {
    const c = contact || {};
    return [
        "BEGIN:VCARD",
        "VERSION:3.0",
        "FN:" + escapeVCard(c.name || "Contact"),
        c.org ? "ORG:" + escapeVCard(c.org) : null,
        c.title ? "TITLE:" + escapeVCard(c.title) : null,
        c.phone ? "TEL;TYPE=CELL:" + escapeVCard(c.phone) : null,
        c.email ? "EMAIL;TYPE=INTERNET:" + escapeVCard(c.email) : null,
        c.note ? "NOTE:" + escapeVCard(c.note) : null,
        "END:VCARD",
    ].filter(Boolean).join("\r\n");
}
export function parseVCards(text) {
    const unfolded = String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n[ \t]/g, "");
    const cards = [];
    const blocks = unfolded.split(/BEGIN:VCARD/i).slice(1);
    for (const block of blocks) {
        const body = block.split(/END:VCARD/i)[0];
        const lines = body.split("\n").map((l) => l.trim()).filter(Boolean);
        const fields = {};
        let fn = "";
        let n = "";
        for (const line of lines) {
            const idx = line.indexOf(":");
            if (idx < 0)
                continue;
            const rawKey = line.slice(0, idx);
            const key = rawKey.split(";")[0].toUpperCase();
            const value = unescapeVCard(line.slice(idx + 1));
            if (key === "FN") fn = value;
            else if (key === "N" && !n) n = value.split(";").filter(Boolean).slice(0, 2).reverse().join(" ");
            else if (key === "TEL" && !fields.phone) fields.phone = value;
            else if (key === "EMAIL" && !fields.email) fields.email = value;
            else if (key === "ORG" && !fields.org) fields.org = value.split(";").filter(Boolean).join(" ");
            else if (key === "TITLE" && !fields.title) fields.title = value;
            else if (key === "NOTE" && !fields.note) fields.note = value;
        }
        const contact = { name: fn || n || fields.email || fields.phone || "Contact", ...fields, source: "vcard" };
        if (contact.email || contact.phone || contact.name)
            cards.push(contact);
    }
    return cards;
}
/* ---------------- CSV ---------------- */
function parseCsvRows(text) {
    const rows = [];
    let row = [];
    let cell = "";
    let quoted = false;
    const src = String(text || "").replace(/^\uFEFF/, "");
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        if (quoted) {
            if (ch === '"') {
                if (src[i + 1] === '"') {
                    cell += '"';
                    i++;
                }
                else {
                    quoted = false;
                }
            }
            else {
                cell += ch;
            }
        }
        else if (ch === '"') {
            quoted = true;
        }
        else if (ch === ",") {
            row.push(cell);
            cell = "";
        }
        else if (ch === "\n") {
            row.push(cell);
            rows.push(row);
            row = [];
            cell = "";
        }
        else if (ch !== "\r") {
            cell += ch;
        }
    }
    if (cell.length || row.length) {
        row.push(cell);
        rows.push(row);
    }
    return rows.filter((r) => r.some((c) => String(c || "").trim()));
}
export function parseContactsCsv(text) {
    const rows = parseCsvRows(text);
    if (rows.length < 2)
        return [];
    const headers = rows[0].map((h) => String(h || "").trim().toLowerCase());
    const find = (...patterns) => headers.findIndex((h) => patterns.some((p) => h.includes(p)));
    const idxFirst = find("first name", "given name");
    const idxLast = find("last name", "family name");
    const idxName = find("full name", "display name", "contact name");
    const idxOrg = find("organization", "company");
    const idxTitle = find("job title", "title");
    const idxEmail = find("e-mail", "email", "mail");
    const idxPhone = find("phone", "mobile", "tel");
    const idxNote = find("note", "description");
    const out = [];
    for (const row of rows.slice(1)) {
        const get = (i) => (i >= 0 ? String(row[i] || "").trim() : "");
        const first = get(idxFirst);
        const last = get(idxLast);
        const full = get(idxName) || [first, last].filter(Boolean).join(" ");
        const emails = [get(idxEmail)].filter(Boolean).join(" ; ").split(/[;\s,]+/).filter((v) => v.includes("@"));
        const phones = [get(idxPhone)].filter(Boolean).join(" ; ").split(/\s*(?:;|,|\/)\s*/).filter((v) => v.replace(/[^\d]/g, "").length >= 5);
        const contact = {
            name: full || emails[0] || phones[0] || "Contact",
            email: emails[0] || "",
            phone: phones[0] || "",
            org: get(idxOrg),
            title: get(idxTitle),
            note: get(idxNote),
            source: "csv",
        };
        if (contact.name || contact.email || contact.phone)
            out.push(contact);
    }
    return out;
}
export function formatContactsCsv(contacts) {
    const esc = (v) => '"' + String(v == null ? "" : v).replace(/"/g, '""') + '"';
    const lines = [["Name", "Email", "Phone", "Organization", "Title", "Notes"].map(esc).join(",")];
    for (const c of contacts) {
        lines.push([c.name, c.email, c.phone, c.org, c.title, c.note].map(esc).join(","));
    }
    return lines.join("\r\n") + "\r\n";
}
/* ---------------- generic paste / device picker / OCR ---------------- */
export function parsePastedContact(text) {
    const raw = String(text || "").trim();
    if (!raw)
        return [];
    if (/BEGIN:VCARD/i.test(raw))
        return parseVCards(raw);
    if (raw.startsWith("{") || raw.startsWith("[")) {
        try {
            const parsed = JSON.parse(raw);
            const arr = Array.isArray(parsed) ? parsed : [parsed];
            return arr.filter((x) => x && typeof x === "object").map((x) => ({
                ...x,
                name: x.name || x.displayName || x.fullName || x.email || x.phone || "Contact",
                email: x.email || (Array.isArray(x.emails) ? x.emails[0] : "") || "",
                phone: x.phone || (Array.isArray(x.phones) ? x.phones[0] : "") || "",
                source: x.onion ? "mesh-card" : "paste",
            }));
        }
        catch {
            /* fall through to loose text extraction */
        }
    }
    if (raw.includes("\n") && raw.includes(",") && !raw.includes("@") === false && /first name|e-mail|email|phone/i.test(raw.split("\n")[0] || ""))
        return parseContactsCsv(raw);
    const emails = raw.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || [];
    const phones = raw.match(/(?:\+?\d[\d\s().-]{6,}\d)/g) || [];
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const name = lines.find((l) => !l.includes("@") && l.replace(/[^\d\s+().-]/g, "").length > 2 && /[A-Za-z]/.test(l)) || "";
    if (!emails.length && !phones.length && !name)
        return [];
    return [{ name: name.slice(0, 80) || emails[0] || phones[0], email: emails[0] || "", phone: (phones[0] || "").trim(), source: "paste" }];
}
export async function importFromDevicePicker() {
    if (!navigator.contacts || typeof navigator.contacts.select !== "function")
        throw new Error("This browser does not expose a device contacts picker. Export CSV/vCard from Gmail or your contacts app and import the file instead.");
    const props = ["name", "email", "tel"];
    const selected = await navigator.contacts.select(props, { multiple: true });
    let added = 0;
    for (const item of selected || []) {
        const name = Array.isArray(item.name) ? item.name[0] : item.name || "";
        const email = Array.isArray(item.email) ? item.email[0] : item.email || "";
        const phone = Array.isArray(item.tel) ? item.tel[0] : item.tel || "";
        if (!name && !email && !phone)
            continue;
        addContact({ name, email, phone, source: "device-contacts" }, { merge: true });
        added++;
    }
    return added;
}
export function businessCardTextExtractionSupported() {
    return typeof window !== "undefined" && "TextDetector" in window;
}
export async function importContactsFromImage(file) {
    if (!businessCardTextExtractionSupported())
        throw new Error("On-device photo text recognition is not available in this browser. Use device contacts or a CSV/vCard export instead.");
    let bitmap;
    try {
        bitmap = await createImageBitmap(file);
        const detector = new window.TextDetector();
        const blocks = await detector.detect(bitmap);
        const text = (blocks || []).map((b) => b.rawText || b.text || "").filter(Boolean).join("\n");
        const contacts = parsePastedContact(text);
        if (!contacts.length)
            throw new Error("No name, email or phone number was found in that photo");
        for (const c of contacts)
            addContact({ ...c, source: "photo" }, { merge: true });
        return contacts.length;
    }
    catch (e) {
        if (e && /No name|not available/i.test(e.message || ""))
            throw e;
        throw new Error("Could not read the photo: " + (e && e.message ? e.message : String(e)));
    }
    finally {
        try {
            bitmap?.close?.();
        }
        catch { /* ignore */ }
    }
}
export function contactShareValue(contact) {
    const endpoints = selectEndpoints(contactEndpoints(contact, { all: true }), { reach: ["shared", "public"] });
    if (contact?.mesh || contact?.onion)
        return JSON.stringify({
            v: 1,
            kind: contact.kind || "human",
            name: contact.name,
            deviceId: contact.deviceId || contact.nodeId || "",
            nodeId: contact.nodeId || contact.deviceId || "",
            pub: contact.pub || "",
            owner: contact.owner || contact.pub || "",
            e2ePub: contact.e2ePub || "",
            onion: contact.onion || "",
            token: contact.token || "",
            endpoints,
            services: contact.services || [],
        });
    if (contact?.device && contact?.deviceId)
        return JSON.stringify({
            v: 1,
            kind: contact.kind || "human",
            name: contact.name,
            deviceId: contact.deviceId,
            nodeId: contact.nodeId || contact.deviceId,
            pub: contact.pub || "",
            owner: contact.owner || contact.pub || "",
            e2ePub: contact.e2ePub || "",
            endpoints,
        });
    return contactCardString(contact);
}
