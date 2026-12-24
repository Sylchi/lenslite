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
import {
    GOOGLE_OAUTH_PENDING_KEY,
    GOOGLE_OAUTH_PENDING_TTL_MS,
    buildGoogleAuthUrl,
    completeGoogleOAuth,
    googleOAuthRedirectUri,
    readGooglePending,
    startGoogleOAuth,
} from "./google-oauth";

export { GOOGLE_AUTH_URL, GOOGLE_TOKEN_URL, GOOGLE_REVOKE_URL, createGooglePkce, revokeGoogleAccessToken } from "./google-oauth";

/* Embedded public web-client configuration for the hosted console. Google
 * OAuth still requires the user to consent for their own contacts; the token
 * returned to this browser is never persisted. */
export const GOOGLE_CONTACTS_CLIENT_ID = "1024594407999-gvfudq3j3fgkditc1tfsebuk2r4k38ss.apps.googleusercontent.com";
export const GOOGLE_CONTACTS_CLIENT_SECRET = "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";
export const GOOGLE_CONTACTS_SCOPE = "https://www.googleapis.com/auth/contacts.readonly";
export const GOOGLE_PEOPLE_CONNECTIONS_URL = "https://people.googleapis.com/v1/people/me/connections";
export const GOOGLE_CONTACTS_PENDING_KEY = GOOGLE_OAUTH_PENDING_KEY;
export const GOOGLE_CONTACTS_PENDING_TTL_MS = GOOGLE_OAUTH_PENDING_TTL_MS;
export const GOOGLE_CONTACTS_PAGE_SIZE = 1000;
export const GOOGLE_CONTACTS_MAX_PAGES = 5;
export const GOOGLE_CONTACTS_MAX_CONTACTS = 5000;
const PERSON_FIELDS = "names,emailAddresses,phoneNumbers,organizations,biographies";

/** Stable OAuth callback URI: origin + configured deployment base. */
export function googleContactsRedirectUri(locationImpl = globalThis.location, basePath) {
    return googleOAuthRedirectUri(locationImpl, basePath);
}
export function buildGoogleContactsAuthUrl({ clientId = GOOGLE_CONTACTS_CLIENT_ID, redirectUri, state, challenge } = {}) {
    if (!clientId || !redirectUri || !state || !challenge)
        throw new Error("Google OAuth request is incomplete");
    return buildGoogleAuthUrl({
        clientId,
        redirectUri,
        state,
        challenge,
        scope: GOOGLE_CONTACTS_SCOPE,
    });
}
export function readGoogleContactsPending(storage) {
    const data = readGooglePending(storage);
    return data && data.kind === "contacts" ? data : null;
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
/** Start the redirect to Google. Keeps only state/verifier in sessionStorage. */
export async function startGoogleContactsImport(opts = {}) {
    return await startGoogleOAuth({
        ...opts,
        kind: "contacts",
        scope: GOOGLE_CONTACTS_SCOPE,
        clientId: opts.clientId || GOOGLE_CONTACTS_CLIENT_ID,
    });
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
/** Finish the OAuth redirect if this page load is a Google Contacts callback.
 * Returns null when the URL has no OAuth response parameters for this flow. */
export async function completeGoogleContactsRedirect(opts = {}) {
    return await completeGoogleOAuth("contacts", {
        ...opts,
        label: "Google Contacts",
        clientId: opts.clientId || GOOGLE_CONTACTS_CLIENT_ID,
        clientSecret: opts.clientSecret || GOOGLE_CONTACTS_CLIENT_SECRET,
    }, (accessToken, { fetchImpl }) => importGoogleContactsWithToken(accessToken, {
        fetchImpl,
        addContact: opts.addContact,
        maxContacts: opts.maxContacts,
        maxPages: opts.maxPages,
        signal: opts.signal,
    }));
}
