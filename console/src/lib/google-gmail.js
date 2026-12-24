/* Direct browser Gmail inbox pull.
 *
 * Uses the same embedded Google OAuth web-client credentials as Google
 * Contacts with the Gmail readonly scope, Authorization Code + PKCE and the
 * Gmail REST API directly from the browser. The pending verifier/state is the
 * only thing kept in sessionStorage, the access token lives only in memory and
 * is revoked when the pull finishes. Imported messages are stored locally in
 * the browser's Exchange mail state with the same from/to/subject/body/sentAt
 * keys as signed .mail.mesh messages, bounded in count and body size.
 */
import { S, save } from "./store";
import { GOOGLE_CONTACTS_CLIENT_ID, GOOGLE_CONTACTS_CLIENT_SECRET } from "./google-contacts";
import {
    GOOGLE_OAUTH_PENDING_KEY,
    GOOGLE_OAUTH_PENDING_TTL_MS,
    completeGoogleOAuth,
    readGooglePending,
    startGoogleOAuth,
} from "./google-oauth";

export const GOOGLE_GMAIL_CLIENT_ID = GOOGLE_CONTACTS_CLIENT_ID;
export const GOOGLE_GMAIL_CLIENT_SECRET = GOOGLE_CONTACTS_CLIENT_SECRET;
export const GOOGLE_GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
export const GOOGLE_GMAIL_LIST_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
export const GOOGLE_GMAIL_MESSAGE_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
export const GOOGLE_GMAIL_PENDING_KEY = GOOGLE_OAUTH_PENDING_KEY;
export const GOOGLE_GMAIL_PENDING_TTL_MS = GOOGLE_OAUTH_PENDING_TTL_MS;
export const GOOGLE_GMAIL_MAX_MESSAGES = 50;
export const GOOGLE_GMAIL_HARD_MAX_MESSAGES = 100;
export const GOOGLE_GMAIL_STORAGE_LIMIT = 200;
export const GOOGLE_GMAIL_MAX_BODY_CHARS = 50_000;
const MAX_PART_B64_CHARS = GOOGLE_GMAIL_MAX_BODY_CHARS * 4;
const MAX_PARTS = 200;
const MAX_PART_DEPTH = 20;
const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function cleanText(value, max) {
    return String(value == null ? "" : value).trim().slice(0, max);
}
function cleanHeader(value, max) {
    return String(value == null ? "" : value).replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}
function decodeBase64Url(input) {
    let s = String(input || "").replace(/-/g, "+").replace(/_/g, "/").replace(/\s+/g, "");
    if (!s)
        return "";
    while (s.length % 4)
        s += "=";
    const out = [];
    for (let i = 0; i < s.length; i += 4) {
        const c1 = BASE64.indexOf(s[i]);
        const c2 = BASE64.indexOf(s[i + 1]);
        const c3 = s[i + 2] === "=" ? -1 : BASE64.indexOf(s[i + 2]);
        const c4 = s[i + 3] === "=" ? -1 : BASE64.indexOf(s[i + 3]);
        if (c1 < 0 || c2 < 0)
            return "";
        const n = (c1 << 18) | (c2 << 12) | ((c3 < 0 ? 0 : c3) << 6) | (c4 < 0 ? 0 : c4);
        out.push((n >>> 16) & 255);
        if (c3 >= 0)
            out.push((n >>> 8) & 255);
        if (c4 >= 0)
            out.push(n & 255);
    }
    try {
        return new TextDecoder().decode(Uint8Array.from(out));
    }
    catch {
        return "";
    }
}
function htmlToText(html) {
    let s = String(html || "");
    s = s.replace(/<(script|style|head)[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
    s = s.replace(/<br\s*\/?>/gi, "\n");
    s = s.replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n");
    s = s.replace(/<li[^>]*>/gi, "• ");
    s = s.replace(/<[^>]*>/g, " ");
    s = s.replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'");
    s = s.replace(/&#(\d+);/g, (_, digits) => {
        const code = Number(digits);
        return code >= 32 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
    });
    s = s.replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
        const code = Number.parseInt(hex, 16);
        return code >= 32 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
    });
    return s.replace(/[ \t\f\v]+/g, " ").replace(/\s*\n\s*/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
function extractGmailBody(payload) {
    if (!payload || typeof payload !== "object")
        return "";
    const plain = [];
    const html = [];
    let plainChars = 0;
    let htmlChars = 0;
    const stack = [{ part: payload, depth: 0 }];
    let visited = 0;
    while (stack.length && visited < MAX_PARTS) {
        const item = stack.pop();
        visited++;
        const part = item && item.part;
        if (!part || typeof part !== "object")
            continue;
        const mime = String(part.mimeType || "").toLowerCase();
        const data = part.body && typeof part.body.data === "string" ? part.body.data : "";
        const attachment = !!(part.body && part.body.attachmentId) || (!!part.filename && !mime.startsWith("text/"));
        if (data && !attachment) {
            const raw = data.length > MAX_PART_B64_CHARS ? data.slice(0, MAX_PART_B64_CHARS) : data;
            const text = decodeBase64Url(raw);
            if (mime === "text/html" && htmlChars < GOOGLE_GMAIL_MAX_BODY_CHARS * 2) {
                const piece = text.slice(0, GOOGLE_GMAIL_MAX_BODY_CHARS * 2 - htmlChars);
                html.push(piece);
                htmlChars += piece.length;
            }
            else if ((mime === "text/plain" || !mime) && plainChars < GOOGLE_GMAIL_MAX_BODY_CHARS) {
                const piece = text.slice(0, GOOGLE_GMAIL_MAX_BODY_CHARS - plainChars);
                plain.push(piece);
                plainChars += piece.length;
            }
        }
        if (item.depth < MAX_PART_DEPTH && Array.isArray(part.parts)) {
            for (let i = part.parts.length - 1; i >= 0; i--)
                stack.push({ part: part.parts[i], depth: item.depth + 1 });
        }
    }
    const plainText = plain.join("\n").trim();
    if (plainText)
        return plainText.slice(0, GOOGLE_GMAIL_MAX_BODY_CHARS);
    return htmlToText(html.join("\n")).slice(0, GOOGLE_GMAIL_MAX_BODY_CHARS);
}
function headerMap(headers) {
    const map = new Map();
    if (!Array.isArray(headers))
        return map;
    for (const header of headers.slice(0, 200)) {
        if (!header || typeof header !== "object")
            continue;
        const name = cleanHeader(header.name, 80).toLowerCase();
        if (!name || map.has(name))
            continue;
        map.set(name, cleanHeader(header.value, 4000));
    }
    return map;
}
/** Convert one Gmail API message resource into a bounded local email record. */
export function parseGmailMessage(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return null;
    const rawId = cleanHeader(raw.id, 160);
    if (!rawId || !/^[A-Za-z0-9_-]+$/.test(rawId))
        return null;
    const headers = headerMap(raw.payload && raw.payload.headers);
    const from = cleanHeader(headers.get("from"), 320);
    const to = cleanHeader(headers.get("to"), 1000);
    const subject = cleanHeader(headers.get("subject"), 500);
    const snippet = cleanHeader(raw.snippet, 500);
    let body = "";
    try {
        body = extractGmailBody(raw.payload);
    }
    catch {
        body = "";
    }
    if (!body)
        body = snippet;
    const internalDate = Number(raw.internalDate);
    let sentAt = Number.isFinite(internalDate) && internalDate > 0 ? internalDate : Date.parse(headers.get("date") || "");
    if (!Number.isFinite(sentAt) || sentAt < 0)
        sentAt = 0;
    if (!from && !to && !subject && !body && !snippet)
        return null;
    return {
        id: "gmail:" + rawId.slice(0, 120),
        threadId: cleanHeader(raw.threadId, 128),
        from: from || "(unknown sender)",
        to,
        subject,
        body: body.slice(0, GOOGLE_GMAIL_MAX_BODY_CHARS),
        snippet,
        sentAt: Math.trunc(sentAt),
        source: "gmail",
    };
}
function normalizeMaxMessages(value) {
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < 1)
        return GOOGLE_GMAIL_MAX_MESSAGES;
    return Math.min(GOOGLE_GMAIL_HARD_MAX_MESSAGES, n);
}
/** Parse a Gmail messages.list response with a bounded result set. */
export function parseGmailListResponse(data, opts = {}) {
    const max = normalizeMaxMessages(opts.limit);
    const messages = data && Array.isArray(data.messages) ? data.messages : [];
    const ids = [];
    const seen = new Set();
    for (const message of messages) {
        if (ids.length >= max)
            break;
        const id = cleanHeader(message && message.id, 160);
        if (!id || !/^[A-Za-z0-9_-]+$/.test(id) || seen.has(id))
            continue;
        seen.add(id);
        ids.push(id);
    }
    return {
        ids,
        received: messages.length,
        nextPageToken: data && typeof data.nextPageToken === "string" ? data.nextPageToken.slice(0, 2048) : "",
    };
}
async function readJson(res) {
    try {
        const text = await res.text();
        if (!text)
            return null;
        try {
            return JSON.parse(text);
        }
        catch {
            return { message: text.slice(0, 240) };
        }
    }
    catch {
        return null;
    }
}
/** Merge parsed Gmail messages into local mail state, deduped and bounded. */
export function storeGmailMessages(messages, opts = {}) {
    const state = opts.state || S;
    if (!state.mail || typeof state.mail !== "object" || Array.isArray(state.mail))
        state.mail = { addresses: [], inbox: [], sent: [], gmail: [], error: "" };
    const existing = Array.isArray(state.mail.gmail) ? state.mail.gmail : [];
    const byId = new Map();
    for (const message of existing) {
        if (message && typeof message === "object" && typeof message.id === "string" && message.id)
            byId.set(message.id, message);
    }
    let newMessages = 0;
    let updated = 0;
    let skipped = 0;
    const list = Array.isArray(messages) ? messages : [];
    for (const message of list) {
        if (!message || typeof message !== "object" || typeof message.id !== "string" || !message.id) {
            skipped++;
            continue;
        }
        if (byId.has(message.id))
            updated++;
        else
            newMessages++;
        byId.set(message.id, message);
    }
    const all = Array.from(byId.values()).sort((a, b) => (Number(b.sentAt) || 0) - (Number(a.sentAt) || 0) || String(b.id || "").localeCompare(String(a.id || "")));
    const maxStored = Math.max(1, Math.min(500, Number.isSafeInteger(Number(opts.maxStored)) ? Number(opts.maxStored) : GOOGLE_GMAIL_STORAGE_LIMIT));
    const stored = all.slice(0, maxStored);
    const imported = newMessages + updated;
    state.mail.gmail = stored;
    if (!opts.state && imported > 0 && opts.save !== false)
        (typeof opts.save === "function" ? opts.save : save)();
    return {
        imported,
        newMessages,
        updated,
        stored: stored.length,
        skipped,
        truncated: all.length > maxStored,
    };
}
/** Pull recent Gmail messages with an in-memory access token and store locally. */
export async function importGmailMessagesWithToken(token, opts = {}) {
    const accessToken = String(token || "").trim();
    if (!accessToken)
        throw new Error("Google access token is missing");
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    if (typeof fetchImpl !== "function")
        throw new Error("Fetch is unavailable");
    const maxMessages = normalizeMaxMessages(opts.maxMessages);
    const listUrl = new URL(GOOGLE_GMAIL_LIST_URL);
    listUrl.searchParams.set("maxResults", String(maxMessages));
    listUrl.searchParams.set("labelIds", opts.labelIds ? String(opts.labelIds).slice(0, 64) : "INBOX");
    if (opts.query)
        listUrl.searchParams.set("q", String(opts.query).slice(0, 512));
    let res;
    try {
        res = await fetchImpl(listUrl.href, {
            method: "GET",
            headers: { authorization: "Bearer " + accessToken, accept: "application/json" },
            cache: "no-store",
            signal: opts.signal,
        });
    }
    catch (e) {
        throw new Error("Could not reach Gmail API: " + (e && e.message ? e.message : String(e)));
    }
    const listData = await readJson(res);
    if (res.status === 401 || res.status === 403)
        throw new Error("Gmail authorization failed (HTTP " + res.status + "). Check that the gmail.readonly scope was granted and reconnect.");
    if (!res.ok)
        throw new Error((listData && listData.error && listData.error.message) || (listData && listData.message) || ("Gmail list request failed (HTTP " + res.status + ")"));
    const listed = parseGmailListResponse(listData, { limit: maxMessages });
    const messages = [];
    let skipped = 0;
    for (const id of listed.ids) {
        const detailUrl = new URL(GOOGLE_GMAIL_MESSAGE_URL + "/" + encodeURIComponent(id));
        detailUrl.searchParams.set("format", "full");
        let detailRes;
        try {
            detailRes = await fetchImpl(detailUrl.href, {
                method: "GET",
                headers: { authorization: "Bearer " + accessToken, accept: "application/json" },
                cache: "no-store",
                signal: opts.signal,
            });
        }
        catch (e) {
            throw new Error("Could not reach Gmail API: " + (e && e.message ? e.message : String(e)));
        }
        const detailData = await readJson(detailRes);
        if (detailRes.status === 401 || detailRes.status === 403)
            throw new Error("Gmail authorization failed (HTTP " + detailRes.status + "). Check that the gmail.readonly scope was granted and reconnect.");
        if (!detailRes.ok) {
            skipped++;
            continue;
        }
        const parsed = parseGmailMessage(detailData);
        if (parsed)
            messages.push(parsed);
        else
            skipped++;
    }
    const stored = storeGmailMessages(messages, opts);
    return {
        ok: true,
        fetched: listed.ids.length,
        imported: stored.imported,
        newMessages: stored.newMessages,
        updated: stored.updated,
        skipped: skipped + stored.skipped,
        stored: stored.stored,
        truncated: !!listed.nextPageToken || listed.received > listed.ids.length || stored.truncated,
    };
}
export function readGoogleGmailPending(storage) {
    const data = readGooglePending(storage);
    return data && data.kind === "gmail" ? data : null;
}
/** Redirect to Google for Gmail readonly access. */
export async function startGoogleGmailImport(opts = {}) {
    return await startGoogleOAuth({
        ...opts,
        kind: "gmail",
        scope: GOOGLE_GMAIL_SCOPE,
        clientId: opts.clientId || GOOGLE_GMAIL_CLIENT_ID,
    });
}
/** Finish the Gmail OAuth redirect and pull recent inbox messages. */
export async function completeGoogleGmailRedirect(opts = {}) {
    return await completeGoogleOAuth("gmail", {
        ...opts,
        label: "Gmail",
        clientId: opts.clientId || GOOGLE_GMAIL_CLIENT_ID,
        clientSecret: opts.clientSecret || GOOGLE_GMAIL_CLIENT_SECRET,
    }, (accessToken, { fetchImpl }) => importGmailMessagesWithToken(accessToken, {
        fetchImpl,
        state: opts.state,
        save: opts.save,
        maxMessages: opts.maxMessages,
        maxStored: opts.maxStored,
        labelIds: opts.labelIds,
        query: opts.query,
        signal: opts.signal,
    }));
}
