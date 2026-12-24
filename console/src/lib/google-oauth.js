/* Shared browser-only Google OAuth 2.0 Authorization Code + PKCE helpers.
 *
 * Callers supply their own Google web-client ID/secret and scope. Nothing is
 * persisted except the short-lived pending state/verifier needed for the
 * redirect round-trip, and access tokens exist only in memory while an import
 * runs. Tokens are revoked when the import finishes.
 */
export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
export const GOOGLE_OAUTH_PENDING_KEY = "lenslite.google.oauth.pending.v1";
export const GOOGLE_OAUTH_PENDING_TTL_MS = 10 * 60 * 1000;
const GOOGLE_OAUTH_KINDS = new Set(["contacts", "gmail"]);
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
export function createGoogleOAuthState(cryptoImpl = globalThis.crypto) {
    return base64UrlBytes(randomBytes(24, cryptoImpl));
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
export function googleOAuthRedirectUri(locationImpl = globalThis.location, basePath = configuredBasePath()) {
    const origin = locationImpl && locationImpl.origin ? String(locationImpl.origin) : "";
    if (!origin)
        throw new Error("Google OAuth requires a browser origin");
    return new URL(normalizeBasePath(basePath), origin).href;
}
export function buildGoogleAuthUrl({ clientId, redirectUri, state, challenge, scope } = {}) {
    if (!clientId || !redirectUri || !state || !challenge || !scope)
        throw new Error("Google OAuth request is incomplete");
    const url = new URL(GOOGLE_AUTH_URL);
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", scope);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("access_type", "online");
    url.searchParams.set("prompt", "select_account");
    return url.href;
}
export function safeGoogleSessionStorage() {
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
export function readGooglePending(storage = safeGoogleSessionStorage()) {
    const raw = storageGet(storage, GOOGLE_OAUTH_PENDING_KEY);
    if (!raw)
        return null;
    try {
        const data = JSON.parse(raw);
        if (!data || data.v !== 1 || !GOOGLE_OAUTH_KINDS.has(data.kind) || typeof data.state !== "string" || typeof data.verifier !== "string" || typeof data.redirectUri !== "string" || !Number.isFinite(Number(data.createdAt)))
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
function oauthErrorMessage(error, description, label) {
    const code = cleanText(error, 120);
    if (code === "access_denied")
        return label + " access was cancelled";
    if (code === "invalid_request")
        return "Google rejected the OAuth request. Check the authorized redirect URI for this site.";
    return cleanText(description, 240) || (code ? "Google OAuth error: " + code : label + " sign-in failed");
}
/** Start a redirect to Google. Keeps only state/verifier in sessionStorage. */
export async function startGoogleOAuth(opts = {}) {
    const locationImpl = opts.location || globalThis.location;
    const storage = opts.sessionStorage || safeGoogleSessionStorage();
    const cryptoImpl = opts.crypto || globalThis.crypto;
    const redirectUri = opts.redirectUri || googleOAuthRedirectUri(locationImpl, opts.basePath);
    const { verifier, challenge } = await createGooglePkce(cryptoImpl);
    const state = opts.state || createGoogleOAuthState(cryptoImpl);
    const authUrl = buildGoogleAuthUrl({
        clientId: opts.clientId,
        redirectUri,
        state,
        challenge,
        scope: opts.scope,
    });
    const pending = {
        v: 1,
        kind: opts.kind,
        state,
        verifier,
        redirectUri,
        createdAt: Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now(),
    };
    if (!storageSet(storage, GOOGLE_OAUTH_PENDING_KEY, JSON.stringify(pending)))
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
async function exchangeGoogleAuthCode({ code, pending, clientId, clientSecret, fetchImpl }) {
    const form = new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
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
    return accessToken;
}
/** Finish an OAuth redirect for one flow. Returns null when this page load is
 * not an OAuth response for that flow. */
export async function completeGoogleOAuth(kind, opts = {}, importWithToken) {
    const locationImpl = opts.location || globalThis.location;
    if (!locationImpl)
        return null;
    const label = opts.label || (kind === "gmail" ? "Gmail" : "Google Contacts");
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
    const storage = opts.sessionStorage || safeGoogleSessionStorage();
    const pendingBefore = readGooglePending(storage);
    if (pendingBefore && pendingBefore.kind !== kind)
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
    storageRemove(storage, GOOGLE_OAUTH_PENDING_KEY);
    if (error)
        throw new Error(oauthErrorMessage(error, params.get("error_description") || "", label));
    const pending = pendingBefore;
    if (!pending || pending.kind !== kind)
        throw new Error(label + " sign-in expired or was started in another browser tab. Close this tab and try again.");
    const nowMs = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
    if (nowMs - Number(pending.createdAt) > GOOGLE_OAUTH_PENDING_TTL_MS || Number(pending.createdAt) > nowMs + 60000)
        throw new Error(label + " sign-in expired. Try again.");
    if (!returnedState || returnedState !== pending.state)
        throw new Error(label + " sign-in state did not match this tab. Try again.");
    if (!code)
        throw new Error("Google did not return an authorization code");
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    if (typeof fetchImpl !== "function")
        throw new Error("Fetch is unavailable");
    const accessToken = await exchangeGoogleAuthCode({
        code,
        pending,
        clientId: opts.clientId,
        clientSecret: opts.clientSecret,
        fetchImpl,
    });
    try {
        return await importWithToken(accessToken, { fetchImpl });
    }
    finally {
        if (opts.revoke !== false)
            await revokeGoogleAccessToken(accessToken, { fetchImpl, timeoutMs: opts.revokeTimeoutMs });
    }
}
