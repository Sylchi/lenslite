/* Direct browser Google Contacts import.
 *
 * Uses Google's OAuth 2.0 Authorization Code + PKCE redirect flow and the
 * People API directly from the browser. There is no backend, cookie or token
 * proxy: the pending OAuth verifier/state lives briefly in sessionStorage for
 * the redirect round-trip, the access token exists only in memory, and the
 * token is revoked as soon as the import finishes. Imported contacts are
 * written to the normal local address book in browser state.
 */
import { addContact } from "./contacts";

/* Embedded public web-client configuration for the hosted console. Google
 * OAuth still requires the user to consent for their own contacts; the token
 * returned to this browser is never persisted. */
export const GOOGLE_CONTACTS_CLIENT_ID = "1024594407999-gvfudq3j3fgkditc1tfsebuk2r4k38ss.apps.googleusercontent.com";
export const GOOGLE_CONTACTS_CLIENT_SECRET = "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";
export const GOOGLE_CONTACTS_SCOPE = "https://www.googleapis.com/auth/contacts.readonly";
export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
export const GOOGLE_PEOPLE_CONNECTIONS_URL = "https://people.googleapis.com/v1/people/me/connections";
export const GOOGLE_CONTACTS_PENDING_KEY = "lenslite.google.contacts.pending.v1";
export const GOOGLE_CONTACTS_PENDING_TTL_MS = 10 * 60 * 1000;
export const GOOGLE_CONTACTS_PAGE_SIZE = 1000;
export const GOOGLE_CONTACTS_MAX_PAGES = 5;
export const GOOGLE_CONTACTS_MAX_CONTACTS = 5000;
const PERSON_FIELDS = "names,emailAddresses,phoneNumbers,organizations,biographies";

const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
function base64UrlBytes(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; i += 3) {
        const a = bytes[i];
        const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
        const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
        const n = (a << 16) | (b << 8) | c;
        out += BASE64URL[(n >>> 18) & 63] + BASE64URL[(n >>> 12) & 63];
        if (i + 1 < bytes.length)
            out += BASE64URL[(n >>> 6) & 63];
        if (i + 2 < bytes.length)
            out += BASE64URL[n & 63];
    }
    return out;
}
function randomBytes(length, cryptoImpl = globalThis.crypto) {
    if (!cryptoImpl || typeof cryptoImpl.getRandomValues !== "function")
        throw new Error("Secure browser randomness is unavailable");
    const out = new Uint8Array(length);
    cryptoImpl.getRandomValues(out);
    return out;
}
export async function createGooglePkce(cryptoImpl = globalThis.crypto) {
    if (!cryptoImpl || !cryptoImpl.subtle || typeof cryptoImpl.subtle.digest !== "function")
        throw new Error("WebCrypto is unavailable for PKCE");
    const verifier = base64UrlBytes(randomBytes(32, cryptoImpl));
    const digest = await cryptoImpl.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    return { verifier, challenge: base64UrlBytes(new Uint8Array(digest)) };
}
function configuredBasePath() {
    try {
        const base = import.meta.env && import.meta.env.BASE_URL;
        if (typeof base === "string" && base)
            return base;
    }
    catch { /* non-Vite test environments default to root */ }
    return "/";
}
function normalizeBasePath(base) {
    let out = String(base || "/");
    if (!out.startsWith("/"))
        out = "/" + out;
    return out.endsWith("/") ? out : out + "/";
}
/** Stable OAuth callback URI: origin + configured deployment base. */
export function googleContactsRedirectUri(locationImpl = globalThis.location, basePath = configuredBasePath()) {
    const origin = locationImpl && locationImpl.origin ? String(locationImpl.origin) : "";
    if (!origin)
        throw new Error("Google Contacts import requires a browser origin");
    return new URL(normalizeBasePath(basePath), origin).href;
}
export function buildGoogleContactsAuthUrl({ clientId = GOOGLE_CONTACTS_CLIENT_ID, redirectUri, state, challenge } = {}) {
    if (!clientId || !redirectUri || !state || !challenge)
        throw new Error("Google OAuth request is incomplete");
    const url = new URL(GOOGLE_AUTH_URL);
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", GOOGLE_CONTACTS_SCOPE);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("access_type", "online");
    url.searchParams.set("prompt", "select_account");
    return url.href;
}
function safeSessionStorage() {
    try {
        return globalThis.sessionStorage || null;
    }
    catch {
        return null;
    }
}
function storageGet(storage, key) {
    try {
        return storage && typeof storage.getItem === "function" ? storage.getItem(key) : null;
    }
    catch {
        return null;
    }
}
function storageSet(storage, key, value) {
    try {
        if (!storage || typeof storage.setItem !== "function")
            return false;
        storage.setItem(key, value);
        return true;
    }
    catch {
        return false;
    }
}
function storageRemove(storage, key) {
    try {
        if (storage && typeof storage.removeItem === "function")
            storage.removeItem(key);
    }
    catch { /* ignore */ }
}
export function readGoogleContactsPending(storage = safeSessionStorage()) {
    const raw = storageGet(storage, GOOGLE_CONTACTS_PENDING_KEY);
    if (!raw)
        return null;
    try {
        const data = JSON.parse(raw);
        if (!data || data.v !== 1 || typeof data.state !== "string" || typeof data.verifier !== "string" || typeof data.redirectUri !== "string" || !Number.isFinite(Number(data.createdAt)))
            return null;
        if (!data.state || data.state.length > 256 || !data.verifier || data.verifier.length > 256 || !data.redirectUri || data.redirectUri.length > 2048)
            return null;
        return data;
    }
    catch {
        return null;
    }
}
function cleanText(value, max) {
    return String(value == null ? "" : value).trim().slice(0, max);
}
function primaryEntry(list) {
    if (!Array.isArray(list) || !list.length)
        return null;
    return list.find((item) => item && item.metadata && item.metadata.primary === true) || list[0] || null;
}
/** Convert one People API connection into an address-book contact draft. */
export function parseGoogleContactPerson(person) {
    if (!person || typeof person !== "object" || Array.isArray(person))
        return null;
    const nameEntry = primaryEntry(person.names);
    const fullName = cleanText(nameEntry?.displayName, 100)
        || cleanText([nameEntry?.givenName, nameEntry?.familyName].filter(Boolean).join(" "), 100);
    const email = cleanText(primaryEntry(person.emailAddresses)?.value, 160);
    const phone = cleanText(primaryEntry(person.phoneNumbers)?.value, 80);
    if (!fullName && !email && !phone)
        return null;
    const orgEntry = primaryEntry(person.organizations);
    return {
        name: fullName || email || phone || "Contact",
        email,
        phone,
        org: cleanText(orgEntry?.name, 120),
        title: cleanText(orgEntry?.title, 120),
        note: cleanText(primaryEntry(person.biographies)?.value, 800),
        source: "google-contacts",
    };
}
/** Parse a People API connections page with a bounded result size. */
export function parseGoogleContactsResponse(data, opts = {}) {
    const max = Math.max(0, Math.min(GOOGLE_CONTACTS_MAX_CONTACTS, Number.isSafeInteger(Number(opts.limit)) ? Number(opts.limit) : GOOGLE_CONTACTS_MAX_CONTACTS));
    const connections = data && Array.isArray(data.connections) ? data.connections : [];
    const contacts = [];
    for (const person of connections) {
        if (contacts.length >= max)
            break;
        const contact = parseGoogleContactPerson(person);
        if (contact)
            contacts.push(contact);
    }
    return {
        contacts,
        received: connections.length,
        nextPageToken: data && typeof data.nextPageToken === "string" ? data.nextPageToken : "",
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
function oauthErrorMessage(error, description) {
    const code = cleanText(error, 120);
    if (code === "access_denied")
        return "Google Contacts access was cancelled";
    if (code === "invalid_request")
        return "Google rejected the OAuth request. Check the authorized redirect URI for this site.";
    return cleanText(description, 240) || (code ? "Google OAuth error: " + code : "Google OAuth failed");
}
/** Start the redirect to Google. Keeps only state/verifier in sessionStorage. */
export async function startGoogleContactsImport(opts = {}) {
    const locationImpl = opts.location || globalThis.location;
    const storage = opts.sessionStorage || safeSessionStorage();
    const cryptoImpl = opts.crypto || globalThis.crypto;
    const redirectUri = opts.redirectUri || googleContactsRedirectUri(locationImpl, opts.basePath);
    const { verifier, challenge } = await createGooglePkce(cryptoImpl);
    const state = base64UrlBytes(randomBytes(24, cryptoImpl));
    const authUrl = buildGoogleContactsAuthUrl({
        clientId: opts.clientId || GOOGLE_CONTACTS_CLIENT_ID,
        redirectUri,
        state,
        challenge,
    });
    const pending = { v: 1, state, verifier, redirectUri, createdAt: Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now() };
    if (!storageSet(storage, GOOGLE_CONTACTS_PENDING_KEY, JSON.stringify(pending)))
        throw new Error("Browser session storage is unavailable; Google sign-in state cannot be retained for the redirect");
    if (typeof opts.navigate === "function")
        opts.navigate(authUrl);
    else if (locationImpl && typeof locationImpl.assign === "function")
        locationImpl.assign(authUrl);
    else if (locationImpl)
        locationImpl.href = authUrl;
    else
        throw new Error("Browser navigation is unavailable");
    return { authUrl, redirectUri, state };
}
/** Revoke an access token (best effort, bounded wait). Never persisted. */
export async function revokeGoogleAccessToken(token, opts = {}) {
    if (!token)
        return false;
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    if (typeof fetchImpl !== "function")
        return false;
    const timeoutMs = Math.max(250, Math.min(5000, Number(opts.timeoutMs) || 3000));
    let controller = null;
    let timer = null;
    try {
        if (typeof AbortController !== "undefined") {
            controller = new AbortController();
            timer = setTimeout(() => {
                try { controller.abort(); } catch { /* ignore */ }
            }, timeoutMs);
        }
        const res = await fetchImpl(GOOGLE_REVOKE_URL, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: "token=" + encodeURIComponent(token),
            cache: "no-store",
            signal: controller ? controller.signal : undefined,
        });
        return !!(res && res.ok);
    }
    catch {
        return false;
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
}
/** Fetch and import contacts using an in-memory access token. */
export async function importGoogleContactsWithToken(token, opts = {}) {
    const accessToken = String(token || "").trim();
    if (!accessToken)
        throw new Error("Google access token is missing");
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    if (typeof fetchImpl !== "function")
        throw new Error("Fetch is unavailable");
    const addFn = typeof opts.addContact === "function" ? opts.addContact : addContact;
    const maxContacts = Math.max(1, Math.min(GOOGLE_CONTACTS_MAX_CONTACTS, Number.isSafeInteger(Number(opts.maxContacts)) ? Number(opts.maxContacts) : GOOGLE_CONTACTS_MAX_CONTACTS));
    const maxPages = Math.max(1, Math.min(GOOGLE_CONTACTS_MAX_PAGES, Number.isSafeInteger(Number(opts.maxPages)) ? Number(opts.maxPages) : GOOGLE_CONTACTS_MAX_PAGES));
    let pageToken = "";
    let pages = 0;
    let truncated = false;
    const contacts = [];
    while (pages < maxPages && contacts.length < maxContacts) {
        const url = new URL(GOOGLE_PEOPLE_CONNECTIONS_URL);
        url.searchParams.set("personFields", PERSON_FIELDS);
        url.searchParams.set("pageSize", String(Math.min(GOOGLE_CONTACTS_PAGE_SIZE, maxContacts - contacts.length)));
        if (pageToken)
            url.searchParams.set("pageToken", pageToken);
        let res;
        try {
            res = await fetchImpl(url.href, {
                method: "GET",
                headers: { authorization: "Bearer " + accessToken, accept: "application/json" },
                cache: "no-store",
                signal: opts.signal,
            });
        }
        catch (e) {
            throw new Error("Could not reach Google People API: " + (e && e.message ? e.message : String(e)));
        }
        const data = await readJson(res);
        if (res.status === 401 || res.status === 403)
            throw new Error("Google Contacts authorization failed (HTTP " + res.status + "). Check that the contacts.readonly scope was granted and reconnect.");
        if (!res.ok)
            throw new Error((data && data.error && data.error.message) || (data && data.message) || ("Google Contacts request failed (HTTP " + res.status + ")"));
        const page = parseGoogleContactsResponse(data, { limit: maxContacts - contacts.length });
        contacts.push(...page.contacts);
        pages++;
        pageToken = page.nextPageToken;
        if (!pageToken)
            break;
        if (pages >= maxPages || contacts.length >= maxContacts)
            truncated = true;
    }
    let imported = 0;
    let skipped = 0;
    for (const contact of contacts) {
        try {
            addFn({ ...contact, source: "google-contacts" }, { source: "google-contacts", merge: true });
            imported++;
        }
        catch {
            skipped++;
        }
    }
    return { ok: true, fetched: contacts.length, imported, skipped, pages, truncated };
}
function cleanOAuthUrl(locationImpl) {
    try {
        const current = new URL(String(locationImpl.href || ""), locationImpl.origin || "https://example.invalid/");
        for (const key of ["code", "state", "error", "error_description", "scope", "authuser", "prompt", "hd"])
            current.searchParams.delete(key);
        return current.pathname + (current.search ? current.search : "") + (current.hash || "");
    }
    catch {
        return null;
    }
}
/** Finish the OAuth redirect if this page load is a Google Contacts callback.
 * Returns null when the URL has no OAuth response parameters. */
export async function completeGoogleContactsRedirect(opts = {}) {
    const locationImpl = opts.location || globalThis.location;
    if (!locationImpl)
        return null;
    let params;
    try {
        params = new URL(String(locationImpl.href || ""), locationImpl.origin || "https://example.invalid/").searchParams;
    }
    catch {
        return null;
    }
    const code = params.get("code") || "";
    const error = params.get("error") || "";
    const returnedState = params.get("state") || "";
    if (!code && !error && !returnedState)
        return null;
    const cleaned = cleanOAuthUrl(locationImpl);
    if (cleaned !== null) {
        try {
            if (typeof opts.replaceUrl === "function")
                opts.replaceUrl(cleaned);
            else if (typeof globalThis.history !== "undefined" && typeof globalThis.history.replaceState === "function")
                globalThis.history.replaceState(null, "", cleaned);
        }
        catch { /* ignore history restrictions */ }
    }
    const storage = opts.sessionStorage || safeSessionStorage();
    const pending = readGoogleContactsPending(storage);
    storageRemove(storage, GOOGLE_CONTACTS_PENDING_KEY);
    if (error)
        throw new Error(oauthErrorMessage(error, params.get("error_description") || ""));
    if (!pending)
        throw new Error("Google Contacts sign-in expired or was started in another browser tab. Close this tab and try again from Contacts.");
    const nowMs = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
    if (nowMs - Number(pending.createdAt) > GOOGLE_CONTACTS_PENDING_TTL_MS || Number(pending.createdAt) > nowMs + 60000)
        throw new Error("Google Contacts sign-in expired. Try again from Contacts.");
    if (!returnedState || returnedState !== pending.state)
        throw new Error("Google Contacts sign-in state did not match this tab. Try again from Contacts.");
    if (!code)
        throw new Error("Google did not return an authorization code");
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    if (typeof fetchImpl !== "function")
        throw new Error("Fetch is unavailable");
    const form = new URLSearchParams({
        code,
        client_id: opts.clientId || GOOGLE_CONTACTS_CLIENT_ID,
        client_secret: opts.clientSecret || GOOGLE_CONTACTS_CLIENT_SECRET,
        redirect_uri: pending.redirectUri,
        grant_type: "authorization_code",
        code_verifier: pending.verifier,
    });
    let tokenRes;
    try {
        tokenRes = await fetchImpl(GOOGLE_TOKEN_URL, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
            body: form.toString(),
            cache: "no-store",
        });
    }
    catch (e) {
        throw new Error("Could not reach Google's token endpoint: " + (e && e.message ? e.message : String(e)));
    }
    const tokenData = await readJson(tokenRes);
    if (!tokenRes.ok) {
        const detail = tokenData && (tokenData.error_description || tokenData.error || tokenData.message);
        throw new Error(detail || ("Google token exchange failed (HTTP " + tokenRes.status + ")"));
    }
    const accessToken = tokenData && typeof tokenData.access_token === "string" ? tokenData.access_token.trim() : "";
    if (!accessToken)
        throw new Error("Google did not return an access token");
    try {
        return await importGoogleContactsWithToken(accessToken, {
            fetchImpl,
            addContact: opts.addContact,
            maxContacts: opts.maxContacts,
            maxPages: opts.maxPages,
            signal: opts.signal,
        });
    }
    finally {
        if (opts.revoke !== false)
            await revokeGoogleAccessToken(accessToken, { fetchImpl, timeoutMs: opts.revokeTimeoutMs });
    }
}
