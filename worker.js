/* LensLite edge worker.
 *
 * Three jobs, all stateless:
 *   1. Serve the single-file console with the cross-origin isolation headers
 *      SharedArrayBuffer and WebUSB/WASI need.
 *   2. Doorbell: forward an already VAPID-signed, RFC 8291 encrypted Web Push
 *      request to a known push service. It never sees plaintext and never
 *      stores VAPID private keys, subscriptions or cluster state.
 *   3. Git OAuth bridge: complete GitHub's OAuth code flow with the OAuth app
 *      credentials and keep the access token inside an AES-GCM sealed HttpOnly
 *      cookie. The browser talks to GitHub through /api/git/* without ever
 *      seeing the token; the worker keeps no server-side session store.
 */
const PUSH_HOST_SUFFIXES = [
  "fcm.googleapis.com",
  "android.googleapis.com",
  "push.services.mozilla.com",
  "push.apple.com",
  "notify.windows.com",
];

const GIT_API = "https://api.github.com";
const GIT_AUTHORIZE = "https://github.com/login/oauth/authorize";
const GIT_TOKEN = "https://github.com/login/oauth/access_token";
const GIT_STATE_COOKIE = "ll_git_oauth";
const GIT_SESSION_COOKIE = "ll_git_session";
const GIT_STATE_PATH = "/api/git/oauth";
const GIT_SESSION_PATH = "/api/git";
const GIT_STATE_MAX_AGE = 10 * 60;
const GIT_SESSION_MAX_AGE = 30 * 24 * 60 * 60;
const GIT_COOKIE_CONTEXT = "lenslite-git-cookie-v1";
const GIT_MAX_BODY = 16 * 1024 * 1024;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function allowedPushEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "https:") return false;
    if (url.username || url.password) return false;
    if (url.port && url.port !== "443") return false;
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    return PUSH_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith("." + suffix));
  } catch {
    return false;
  }
}

function json(data, status = 200, extraHeaders) {
  const headers = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
  if (extraHeaders) Object.assign(headers, extraHeaders);
  return new Response(JSON.stringify(data), { status, headers });
}

function withSetCookie(response, cookie) {
  if (!cookie) return response;
  const headers = new Headers(response.headers);
  headers.append("set-cookie", cookie);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function b64urlToBytes(value) {
  const s = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
  const pad = s.length % 4 ? "=".repeat(4 - (s.length % 4)) : "";
  const bin = atob(s + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64url(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function textToB64url(text) {
  return bytesToB64url(textEncoder.encode(text));
}

function utf8ToBase64(text) {
  const bytes = textEncoder.encode(text);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function timingSafeEqualText(a, b) {
  const left = textEncoder.encode(String(a || ""));
  const right = textEncoder.encode(String(b || ""));
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}

/* ============================================================
   Web Push doorbell
   ============================================================ */
const MAX_PUSH_BODY = 8192;

async function doorbell(request) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return json({ ok: false, error: "invalid JSON body" }, 400);
  }
  const endpoint = typeof payload.endpoint === "string" ? payload.endpoint : "";
  const token = typeof payload.token === "string" ? payload.token : "";
  const publicKey = typeof payload.publicKey === "string" ? payload.publicKey : "";
  const body = typeof payload.body === "string" ? payload.body : "";
  const ttl = Math.max(0, Math.min(2419200, parseInt(payload.ttl, 10) || 600));
  const urgency = ["very-low", "low", "normal", "high"].includes(payload.urgency) ? payload.urgency : "normal";
  if (!allowedPushEndpoint(endpoint)) return json({ ok: false, error: "push endpoint host is not allowed" }, 400);
  if (!token || !publicKey || !body) return json({ ok: false, error: "missing VAPID token, public key or encrypted body" }, 400);
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) return json({ ok: false, error: "malformed VAPID JWT" }, 400);
  let bytes;
  try {
    bytes = b64urlToBytes(body);
  } catch {
    return json({ ok: false, error: "body is not base64url" }, 400);
  }
  if (!bytes.length || bytes.length > MAX_PUSH_BODY) return json({ ok: false, error: "encrypted push body has an unsupported size" }, 400);

  // The JWT must be an ES256 token whose signature verifies with the supplied
  // public key. Verification happens over WebCrypto here; nothing is stored.
  try {
    const [h, p, s] = token.split(".");
    const header = JSON.parse(textDecoder.decode(b64urlToBytes(h)));
    if (header.alg !== "ES256") return json({ ok: false, error: "VAPID JWT must be ES256" }, 400);
    const claims = JSON.parse(textDecoder.decode(b64urlToBytes(p)));
    const aud = new URL(endpoint).origin;
    if (claims.aud !== aud) return json({ ok: false, error: "VAPID audience does not match the push endpoint" }, 400);
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof claims.exp !== "number" || claims.exp < nowSec || claims.exp > nowSec + 25 * 3600) {
      return json({ ok: false, error: "VAPID token is expired or has an invalid expiry" }, 400);
    }
    const pub = b64urlToBytes(publicKey);
    if (pub.length !== 65 || pub[0] !== 4) return json({ ok: false, error: "VAPID public key must be an uncompressed P-256 point" }, 400);
    const key = await crypto.subtle.importKey("raw", pub, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const sig = b64urlToBytes(s);
    if (sig.length !== 64) return json({ ok: false, error: "VAPID signature must be 64 bytes" }, 400);
    const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, textEncoder.encode(h + "." + p));
    if (!ok) return json({ ok: false, error: "VAPID signature verification failed" }, 400);
  } catch {
    return json({ ok: false, error: "invalid VAPID token" }, 400);
  }

  let upstream;
  try {
    upstream = await fetch(endpoint, {
      method: "POST",
      headers: {
        authorization: "vapid t=" + token + ", k=" + publicKey,
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: String(ttl),
        urgency,
      },
      body: bytes,
    });
  } catch {
    return json({ ok: false, error: "push service unreachable" }, 502);
  }
  try { await upstream.arrayBuffer(); } catch { /* ignore */ }
  if (upstream.status === 201 || upstream.status === 202 || upstream.status === 200) {
    return json({ ok: true, status: upstream.status });
  }
  return json({ ok: false, status: upstream.status, error: "push service rejected the message (" + upstream.status + ")" }, 502);
}

/* ============================================================
   Git OAuth cookie helpers (stateless, sealed client-side)
   ============================================================ */
function readCookie(header, name) {
  if (!header) return null;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== name) continue;
    const raw = part.slice(i + 1).trim();
    try { return decodeURIComponent(raw); } catch { return raw; }
  }
  return null;
}

function serializeCookie(name, value, opts) {
  const parts = [`${name}=${value}`, `Path=${opts.path}`];
  if (opts.maxAge !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(opts.maxAge))}`);
  parts.push("HttpOnly");
  if (opts.secure) parts.push("Secure");
  parts.push(`SameSite=${opts.sameSite || "Lax"}`);
  return parts.join("; ");
}

function isSecureRequest(request, url) {
  return url.protocol === "https:" || request.headers.get("x-forwarded-proto") === "https";
}

function cookieOptions(request, url, path, maxAge) {
  return { path, maxAge, httpOnly: true, secure: isSecureRequest(request, url), sameSite: "Lax" };
}

async function cookieKey(secret) {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(GIT_COOKIE_CONTEXT + "\0" + secret));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function sealCookie(payload, secret) {
  const key = await cookieKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = textEncoder.encode(JSON.stringify(payload));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain));
  return "v1." + bytesToB64url(iv) + "." + bytesToB64url(ct);
}

async function unsealCookie(token, secret) {
  if (!token || !secret) return null;
  const parts = String(token).split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  try {
    const key = await cookieKey(secret);
    const iv = b64urlToBytes(parts[1]);
    const ct = b64urlToBytes(parts[2]);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
    const parsed = JSON.parse(textDecoder.decode(plain));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function gitConfig(request, env) {
  const url = new URL(request.url);
  const clientId = String(env.GITHUB_CLIENT_ID || "").trim();
  const clientSecret = String(env.GITHUB_CLIENT_SECRET || "").trim();
  const repo = String(env.GIT_REPO || "Sylchi/lenslite").trim();
  const branch = String(env.GIT_BRANCH || "main").trim();
  const scope = String(env.GIT_SCOPE || "repo read:user").trim();
  const origin = url.origin;
  const redirectUri = origin + "/api/git/oauth/callback";
  return {
    clientId,
    clientSecret,
    repo,
    branch,
    scope,
    origin,
    redirectUri,
    configured: Boolean(clientId && clientSecret && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)),
  };
}

function sanitizeReturnTo(value) {
  const raw = String(value || "/");
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\") || raw.length > 500) return "/";
  return raw;
}

function appendQueryParam(path, key, value) {
  const hashIdx = path.indexOf("#");
  const hash = hashIdx >= 0 ? path.slice(hashIdx) : "";
  const base = hashIdx >= 0 ? path.slice(0, hashIdx) : path;
  const sep = base.includes("?") ? "&" : "?";
  return base + sep + encodeURIComponent(key) + "=" + encodeURIComponent(value) + hash;
}

function gitErrorRedirect(request, env, returnTo, code, detail) {
  const config = gitConfig(request, env);
  let target = sanitizeReturnTo(returnTo || "/");
  if (!returnTo) {
    const fallbackOrigin = config.origin;
    try { target = new URL("/", fallbackOrigin).pathname; } catch { target = "/"; }
  }
  let url = appendQueryParam(target, "git", "error");
  url = appendQueryParam(url, "git_error", code);
  if (detail) url = appendQueryParam(url, "git_error_detail", String(detail).slice(0, 240));
  return new Response(null, { status: 302, headers: { location: url, "cache-control": "no-store" } });
}

function redirectWithCookies(location, cookies) {
  const headers = new Headers({ location, "cache-control": "no-store" });
  for (const cookie of cookies || []) if (cookie) headers.append("set-cookie", cookie);
  return new Response(null, { status: 302, headers });
}

function isSameOriginWrite(request, url) {
  if (request.method === "GET" || request.method === "HEAD") return true;
  const origin = request.headers.get("origin");
  if (origin) return origin === url.origin;
  const site = request.headers.get("sec-fetch-site");
  if (site) return site === "same-origin";
  // Non-browser clients (curl, tests) do not send Origin/Sec-Fetch-Site; the
  // session cookie is SameSite=Lax + HttpOnly so browsers cannot forge writes.
  return true;
}

/* ============================================================
   GitHub API helpers
   ============================================================ */
async function exchangeGithubToken(config, params) {
  const body = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    ...params,
  });
  let response;
  try {
    response = await fetch(GIT_TOKEN, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "user-agent": "lenslite-worker" },
      body: body.toString(),
    });
  } catch {
    throw Object.assign(new Error("GitHub token endpoint unreachable"), { code: "network_error", status: 502 });
  }
  let data = null;
  try { data = await response.json(); } catch { data = null; }
  if (!response.ok || !data || typeof data.access_token !== "string" || !data.access_token) {
    const err = new Error(
      (data && (data.error_description || data.error)) || "GitHub token exchange failed (HTTP " + response.status + ")",
    );
    err.code = (data && data.error) || "token_exchange_failed";
    err.status = response.ok ? 502 : response.status;
    throw err;
  }
  return data;
}

async function ghFetch(token, path, opts = {}) {
  const headers = {
    accept: opts.accept || "application/vnd.github+json",
    authorization: "Bearer " + token,
    "x-github-api-version": "2022-11-28",
    "user-agent": "lenslite-worker",
    ...(opts.headers || {}),
  };
  let body = opts.body;
  if (opts.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.json);
  }
  return fetch(GIT_API + path, { method: opts.method || "GET", headers, body });
}

async function ghJson(token, path, opts = {}) {
  const response = await ghFetch(token, path, opts);
  let data = null;
  try { data = await response.json(); } catch { data = null; }
  if (!response.ok) {
    const err = new Error((data && data.message) || "GitHub API error (HTTP " + response.status + ")");
    err.httpStatus = response.status;
    err.code = (data && data.errors && data.errors[0] && data.errors[0].code) || "github_error";
    throw err;
  }
  return data;
}

function httpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function normalizeSession(data, fallback) {
  const now = Date.now();
  const session = {
    v: 1,
    token: data.access_token,
    scope: data.scope || fallback.scope || "",
    login: fallback.login || "",
    name: fallback.name || "",
    avatarUrl: fallback.avatarUrl || "",
    clientId: fallback.clientId || "",
    connectedAt: fallback.connectedAt || now,
  };
  if (typeof data.refresh_token === "string" && data.refresh_token) session.refreshToken = data.refresh_token;
  else if (fallback.refreshToken) session.refreshToken = fallback.refreshToken;
  if (typeof data.expires_in === "number" && data.expires_in > 0) session.expiresAt = now + data.expires_in * 1000;
  else if (typeof data.expires_at === "number") session.expiresAt = data.expires_at;
  return session;
}

function isSessionShape(value) {
  return Boolean(
    value &&
      value.v === 1 &&
      typeof value.token === "string" &&
      value.token &&
      typeof value.login === "string" &&
      typeof value.connectedAt === "number",
  );
}

async function readGitSession(request, env) {
  const config = gitConfig(request, env);
  if (!config.clientSecret) return null;
  const raw = readCookie(request.headers.get("cookie"), GIT_SESSION_COOKIE);
  const session = await unsealCookie(raw, config.clientSecret);
  if (!isSessionShape(session)) return null;
  return session;
}

async function currentToken(request, env) {
  const config = gitConfig(request, env);
  const session = await readGitSession(request, env);
  if (!session) return { session: null, token: null, cookie: null, expired: false };
  if (session.expiresAt && session.expiresAt < Date.now() + 60_000) {
    if (!session.refreshToken) return { session: null, token: null, cookie: null, expired: true };
    try {
      const data = await exchangeGithubToken(config, { grant_type: "refresh_token", refresh_token: session.refreshToken });
      const next = normalizeSession(data, session);
      const cookie = serializeCookie(
        GIT_SESSION_COOKIE,
        await sealCookie(next, config.clientSecret),
        cookieOptions(request, new URL(request.url), GIT_SESSION_PATH, GIT_SESSION_MAX_AGE),
      );
      return { session: next, token: next.token, cookie, expired: false };
    } catch {
      return { session: null, token: null, cookie: null, expired: true };
    }
  }
  return { session, token: session.token, cookie: null, expired: false };
}

function clearSessionCookie(request, url) {
  return serializeCookie(GIT_SESSION_COOKIE, "", cookieOptions(request, url, GIT_SESSION_PATH, 0));
}

/* ============================================================
   Git OAuth flow
   ============================================================ */
async function gitOAuthStart(request, env, url) {
  const config = gitConfig(request, env);
  const returnTo = sanitizeReturnTo(url.searchParams.get("return_to") || "/");
  if (!config.configured) return gitErrorRedirect(request, env, returnTo, "not_configured");
  const state = bytesToB64url(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = bytesToB64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = bytesToB64url(new Uint8Array(await crypto.subtle.digest("SHA-256", textEncoder.encode(verifier))));
  const payload = {
    v: 1,
    state,
    verifier,
    redirectUri: config.redirectUri,
    origin: config.origin,
    returnTo,
    scope: config.scope,
    exp: Date.now() + GIT_STATE_MAX_AGE * 1000,
  };
  const sealed = await sealCookie(payload, config.clientSecret);
  const stateCookie = serializeCookie(
    GIT_STATE_COOKIE,
    sealed,
    cookieOptions(request, url, GIT_STATE_PATH, GIT_STATE_MAX_AGE),
  );
  const auth = new URL(GIT_AUTHORIZE);
  auth.searchParams.set("client_id", config.clientId);
  auth.searchParams.set("redirect_uri", config.redirectUri);
  auth.searchParams.set("scope", config.scope);
  auth.searchParams.set("state", state);
  auth.searchParams.set("code_challenge", challenge);
  auth.searchParams.set("code_challenge_method", "S256");
  auth.searchParams.set("allow_signup", "false");
  return redirectWithCookies(auth.toString(), [stateCookie]);
}

async function gitOAuthCallback(request, env, url) {
  const config = gitConfig(request, env);
  const stateCookieClear = serializeCookie(
    GIT_STATE_COOKIE,
    "",
    cookieOptions(request, url, GIT_STATE_PATH, 0),
  );
  if (!config.configured) return redirectWithCookies(appendQueryParam("/", "git_error", "not_configured").replace("/?", "/?git=error&"), [stateCookieClear]);
  const rawState = readCookie(request.headers.get("cookie"), GIT_STATE_COOKIE);
  const payload = await unsealCookie(rawState, config.clientSecret);
  const fallbackReturn = payload && typeof payload.returnTo === "string" ? sanitizeReturnTo(payload.returnTo) : "/";
  if (!payload || payload.v !== 1 || typeof payload.state !== "string" || typeof payload.exp !== "number") {
    return redirectWithCookies(appendQueryParam(appendQueryParam(fallbackReturn, "git", "error"), "git_error", "state_mismatch"), [stateCookieClear]);
  }
  if (payload.exp <= Date.now()) {
    return redirectWithCookies(appendQueryParam(appendQueryParam(fallbackReturn, "git", "error"), "git_error", "auth_expired"), [stateCookieClear]);
  }
  const returnedState = url.searchParams.get("state") || "";
  if (!timingSafeEqualText(returnedState, payload.state)) {
    return redirectWithCookies(appendQueryParam(appendQueryParam(fallbackReturn, "git", "error"), "git_error", "state_mismatch"), [stateCookieClear]);
  }
  const oauthError = (url.searchParams.get("error") || "").trim();
  if (oauthError) {
    let target = appendQueryParam(fallbackReturn, "git", "error");
    target = appendQueryParam(target, "git_error", oauthError);
    const desc = url.searchParams.get("error_description");
    if (desc) target = appendQueryParam(target, "git_error_detail", desc.slice(0, 240));
    return redirectWithCookies(target, [stateCookieClear]);
  }
  const code = url.searchParams.get("code") || "";
  if (!code) {
    return redirectWithCookies(appendQueryParam(appendQueryParam(fallbackReturn, "git", "error"), "git_error", "missing_code"), [stateCookieClear]);
  }
  try {
    const data = await exchangeGithubToken(config, {
      code,
      redirect_uri: payload.redirectUri || config.redirectUri,
      code_verifier: payload.verifier || "",
    });
    let profile = {};
    try {
      const userRes = await ghFetch(data.access_token, "/user");
      if (userRes.ok) profile = await userRes.json();
    } catch { /* profile is optional */ }
    const session = normalizeSession(data, {
      scope: payload.scope || config.scope,
      clientId: config.clientId,
      login: profile.login || "",
      name: profile.name || profile.login || "",
      avatarUrl: profile.avatar_url || "",
    });
    if (!session.login) session.login = "github-user";
    const sealed = await sealCookie(session, config.clientSecret);
    const sessionCookie = serializeCookie(
      GIT_SESSION_COOKIE,
      sealed,
      cookieOptions(request, url, GIT_SESSION_PATH, GIT_SESSION_MAX_AGE),
    );
    const done = appendQueryParam(fallbackReturn, "git", "connected");
    return redirectWithCookies(done, [sessionCookie, stateCookieClear]);
  } catch (err) {
    let target = appendQueryParam(fallbackReturn, "git", "error");
    target = appendQueryParam(target, "git_error", (err && err.code) || "token_exchange_failed");
    if (err && err.message) target = appendQueryParam(target, "git_error_detail", String(err.message).slice(0, 240));
    return redirectWithCookies(target, [stateCookieClear]);
  }
}

/* ============================================================
   Git state API (browser -> worker -> GitHub, cookie token)
   ============================================================ */
function parseRepo(input, config) {
  const repo = String(input || config.repo || "").trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw httpError(400, "invalid_repo", "Repository must be owner/name");
  return repo;
}

function normalizeRepoPath(input) {
  const path = String(input || "").replace(/^\/+/, "");
  if (!path || path.length > 1024) throw httpError(400, "invalid_path", "A repository path is required");
  const parts = path.split("/");
  if (parts.some((p) => !p || p === "." || p === ".." || p.includes("\\"))) {
    throw httpError(400, "invalid_path", "Repository path is not valid");
  }
  return path;
}

function encodePath(path) {
  return path.split("/").map(encodeURIComponent).join("/");
}

async function resolveCommitSha(token, repo, ref) {
  const value = String(ref || "").trim();
  if (/^[0-9a-f]{40}$/i.test(value)) return value;
  if (!value) throw httpError(400, "missing_ref", "A branch or commit is required");
  for (const prefix of ["heads", "tags"]) {
    const res = await ghFetch(token, `/repos/${repo}/git/ref/${prefix}/${encodePath(value)}`);
    if (res.ok) {
      const data = await res.json();
      if (data && data.object && typeof data.object.sha === "string") return data.object.sha;
    }
  }
  const res = await ghFetch(token, `/repos/${repo}/commits/${encodeURIComponent(value)}`);
  if (res.ok) {
    const data = await res.json();
    if (data && typeof data.sha === "string") return data.sha;
  }
  throw httpError(404, "ref_not_found", "Git ref not found: " + value);
}

async function readJsonBody(request) {
  const length = Number(request.headers.get("content-length") || 0);
  if (length > GIT_MAX_BODY) throw httpError(413, "payload_too_large", "Request body is too large");
  const buffer = await request.arrayBuffer();
  if (buffer.byteLength > GIT_MAX_BODY) throw httpError(413, "payload_too_large", "Request body is too large");
  if (!buffer.byteLength) return {};
  try {
    return JSON.parse(textDecoder.decode(buffer));
  } catch {
    throw httpError(400, "invalid_json", "Request body must be valid JSON");
  }
}

async function handleGit(request, env, url) {
  const config = gitConfig(request, env);
  const path = url.pathname;

  if (path === "/api/git/config" && request.method === "GET") {
    return json({
      ok: true,
      configured: config.configured,
      clientId: config.clientId || null,
      redirectUri: config.redirectUri,
      scope: config.scope,
      repo: config.repo,
      branch: config.branch,
      oauthStart: "/api/git/oauth/start",
    });
  }

  if (path === "/api/git/oauth/start" && request.method === "GET") {
    return gitOAuthStart(request, env, url);
  }

  if (path === "/api/git/oauth/callback" && request.method === "GET") {
    return gitOAuthCallback(request, env, url);
  }

  if (!path.startsWith("/api/git/")) return null;

  if (!isSameOriginWrite(request, url)) {
    return json({ ok: false, error: "cross_origin_write", message: "Cross-site Git API writes are not allowed." }, 403);
  }

  if (path === "/api/git/session" && (request.method === "GET" || request.method === "DELETE")) {
    if (request.method === "DELETE") return gitLogout(request, env, url);
    if (!config.configured) {
      return json({
        ok: true,
        configured: false,
        connected: false,
        repo: config.repo,
        branch: config.branch,
        oauthStart: "/api/git/oauth/start",
        message: "GitHub OAuth is not configured on this Worker. Set GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET.",
      });
    }
    const auth = await currentToken(request, env);
    if (!auth.session) {
      if (auth.expired) {
        return json(
          { ok: true, configured: true, connected: false, expired: true, repo: config.repo, branch: config.branch, oauthStart: "/api/git/oauth/start" },
          200,
          { "set-cookie": clearSessionCookie(request, url) },
        );
      }
      return json({
        ok: true,
        configured: true,
        connected: false,
        repo: config.repo,
        branch: config.branch,
        scope: config.scope,
        oauthStart: "/api/git/oauth/start",
      });
    }
    const response = json({
      ok: true,
      configured: true,
      connected: true,
      login: auth.session.login,
      name: auth.session.name || auth.session.login,
      avatarUrl: auth.session.avatarUrl || "",
      scope: auth.session.scope || config.scope,
      repo: config.repo,
      branch: config.branch,
      connectedAt: auth.session.connectedAt,
      expiresAt: auth.session.expiresAt || null,
      canRefresh: Boolean(auth.session.refreshToken),
      oauthStart: "/api/git/oauth/start",
    });
    return auth.cookie ? withSetCookie(response, auth.cookie) : response;
  }

  if (path === "/api/git/logout" && request.method === "POST") {
    return gitLogout(request, env, url);
  }

  const auth = await currentToken(request, env);
  if (!auth.session) {
    const response = json(
      {
        ok: false,
        error: auth.expired ? "git_reauth_required" : "not_connected",
        message: "Connect GitHub before using Git state.",
        oauthStart: "/api/git/oauth/start",
      },
      auth.expired ? 401 : 401,
    );
    if (auth.expired) return withSetCookie(response, clearSessionCookie(request, url));
    return response;
  }

  try {
    const response = await handleGitApi(request, env, url, config, auth);
    return auth.cookie ? withSetCookie(response, auth.cookie) : response;
  } catch (err) {
    const status = Number(err && err.status) || (err && err.httpStatus) || 502;
    return json({ ok: false, error: (err && err.code) || "git_error", message: (err && err.message) || "GitHub request failed" }, status);
  }
}

async function gitLogout(request, env, url) {
  const config = gitConfig(request, env);
  const session = await readGitSession(request, env);
  if (session && config.clientId && config.clientSecret) {
    try {
      await fetch(`${GIT_API}/applications/${encodeURIComponent(config.clientId)}/token`, {
        method: "DELETE",
        headers: {
          accept: "application/vnd.github+json",
          authorization: "Basic " + btoa(config.clientId + ":" + config.clientSecret),
          "content-type": "application/json",
          "user-agent": "lenslite-worker",
        },
        body: JSON.stringify({ access_token: session.token }),
      });
    } catch { /* best effort */ }
  }
  return json({ ok: true }, 200, { "set-cookie": clearSessionCookie(request, url) });
}

async function handleGitApi(request, env, url, config, auth) {
  const token = auth.token;
  const path = url.pathname;
  const method = request.method;

  if (path === "/api/git/gh" || path.startsWith("/api/git/gh/")) {
    if (method === "GET" || method === "HEAD") {
      const rest = path.slice("/api/git/gh/".length);
      if (!/^(repos|users|orgs|user|rate_limit)(\/|$)/.test(rest) || rest.split("/").some((p) => p === ".." || p === ".")) {
        throw httpError(400, "invalid_gh_path", "This GitHub API path is not allowed through the proxy");
      }
      const upstream = await ghFetch(token, "/" + rest + url.search, {
        method,
        accept: request.headers.get("accept") || "application/vnd.github+json",
      });
      const headers = new Headers();
      headers.set("content-type", upstream.headers.get("content-type") || "application/json; charset=utf-8");
      headers.set("cache-control", "no-store");
      for (const name of ["x-ratelimit-remaining", "x-ratelimit-reset", "x-ratelimit-limit", "etag"]) {
        const value = upstream.headers.get(name);
        if (value) headers.set(name, value);
      }
      return new Response(upstream.body, { status: upstream.status, headers });
    }
    throw httpError(405, "method_not_allowed", "The GitHub proxy is read-only; use the /api/git/* endpoints for writes");
  }

  if (path === "/api/git/repo" && method === "GET") {
    const repo = parseRepo(url.searchParams.get("repo"), config);
    const data = await ghJson(token, `/repos/${repo}`);
    return json({
      ok: true,
      full_name: data.full_name,
      owner: data.owner && data.owner.login,
      name: data.name,
      private: Boolean(data.private),
      description: data.description || "",
      default_branch: data.default_branch || config.branch,
      html_url: data.html_url,
      pushed_at: data.pushed_at,
      updated_at: data.updated_at,
      size: data.size,
      permissions: data.permissions || null,
    });
  }

  if (path === "/api/git/tree" && method === "GET") {
    const repo = parseRepo(url.searchParams.get("repo"), config);
    const ref = url.searchParams.get("ref") || config.branch;
    let sha;
    try {
      sha = await resolveCommitSha(token, repo, ref);
    } catch (err) {
      // Empty repositories have no refs yet.
      const repoInfo = await ghFetch(token, `/repos/${repo}`);
      if (repoInfo.ok) {
        const info = await repoInfo.json();
        if (info && info.size === 0) {
          return json({ ok: true, repo, ref, sha: null, tree_sha: null, empty: true, truncated: false, entries: [] });
        }
      }
      throw err;
    }
    const commit = await ghJson(token, `/repos/${repo}/git/commits/${sha}`);
    const tree = await ghJson(token, `/repos/${repo}/git/trees/${commit.tree.sha}?recursive=1`);
    return json({
      ok: true,
      repo,
      ref,
      sha,
      tree_sha: commit.tree.sha,
      empty: false,
      truncated: Boolean(tree.truncated),
      message: commit.message || "",
      entries: (tree.tree || []).map((e) => ({ path: e.path, mode: e.mode, type: e.type, size: e.size || 0, sha: e.sha })),
    });
  }

  if (path === "/api/git/file" && method === "GET") {
    const repo = parseRepo(url.searchParams.get("repo"), config);
    const filePath = normalizeRepoPath(url.searchParams.get("path"));
    const ref = url.searchParams.get("ref") || config.branch;
    const sha = await resolveCommitSha(token, repo, ref);
    const upstream = await ghFetch(token, `/repos/${repo}/contents/${encodePath(filePath)}?ref=${encodeURIComponent(sha)}`, {
      accept: "application/vnd.github.raw+json",
    });
    if (!upstream.ok) {
      let message = "GitHub file request failed (HTTP " + upstream.status + ")";
      try {
        const data = await upstream.json();
        if (data && data.message) message = data.message;
      } catch { /* ignore */ }
      throw httpError(upstream.status === 404 ? 404 : 502, "file_not_found", message);
    }
    const bytes = await upstream.arrayBuffer();
    return new Response(bytes, {
      status: 200,
      headers: {
        "content-type": upstream.headers.get("content-type") || "application/octet-stream",
        "cache-control": "no-store",
        "x-git-path": filePath,
        "x-git-ref": ref,
        "x-git-commit": sha,
      },
    });
  }

  if (path === "/api/git/commits" && method === "GET") {
    const repo = parseRepo(url.searchParams.get("repo"), config);
    const branch = url.searchParams.get("branch") || config.branch;
    const perPage = Math.max(1, Math.min(100, parseInt(url.searchParams.get("per_page") || "20", 10) || 20));
    const list = await ghJson(token, `/repos/${repo}/commits?sha=${encodeURIComponent(branch)}&per_page=${perPage}`);
    return json({
      ok: true,
      repo,
      branch,
      commits: (Array.isArray(list) ? list : []).map((c) => ({
        sha: c.sha,
        message: (c.commit && c.commit.message) || "",
        title: String((c.commit && c.commit.message) || "").split("\n")[0],
        author: (c.author && c.author.login) || (c.commit && c.commit.author && c.commit.author.name) || "",
        date: (c.commit && c.commit.author && c.commit.author.date) || null,
        html_url: c.html_url || "",
      })),
    });
  }

  if (path === "/api/git/commit" && method === "POST") {
    const body = await readJsonBody(request);
    const repo = parseRepo(body.repo, config);
    const branch = String(body.branch || config.branch).trim() || config.branch;
    if (!branch || branch.split("/").some((p) => !p || p === "." || p === "..")) throw httpError(400, "invalid_branch", "Branch name is not valid");
    const message = String(body.message || "").trim();
    if (!message) throw httpError(400, "missing_message", "A commit message is required");
    const changes = Array.isArray(body.changes) ? body.changes : [];
    const deletions = Array.isArray(body.deletions) ? body.deletions : [];
    if (!changes.length && !deletions.length) throw httpError(400, "empty_commit", "At least one file change is required");
    if (changes.length > 200) throw httpError(400, "too_many_changes", "At most 200 file changes per commit");

    const normalizedChanges = changes.map((c) => {
      const filePath = normalizeRepoPath(c && c.path);
      const encoding = c && c.encoding === "base64" ? "base64" : "utf8";
      let content;
      if (encoding === "base64") {
        const raw = String((c && c.content) || "");
        if (!/^[A-Za-z0-9+/=\s_-]*$/.test(raw)) throw httpError(400, "invalid_base64", "File content is not base64: " + filePath);
        content = raw.replace(/\s+/g, "");
      } else {
        content = utf8ToBase64(String((c && c.content) || ""));
      }
      const mode = c && c.mode === "100755" ? "100755" : c.mode === "120000" ? "120000" : "100644";
      return { path: filePath, content, mode };
    });
    const normalizedDeletions = deletions.map((p) => normalizeRepoPath(p));

    const refPath = encodePath(branch);
    const head = await ghJson(token, `/repos/${repo}/git/ref/heads/${refPath}`);
    const headSha = head.object && head.object.sha;
    if (!headSha) throw httpError(502, "bad_ref", "GitHub returned no head commit for " + branch);
    const headCommit = await ghJson(token, `/repos/${repo}/git/commits/${headSha}`);
    const baseTree = headCommit.tree && headCommit.tree.sha;
    if (!baseTree) throw httpError(502, "bad_tree", "GitHub returned no tree for " + headSha);

    const tree = [];
    for (const change of normalizedChanges) {
      const blob = await ghJson(token, `/repos/${repo}/git/blobs`, {
        method: "POST",
        json: { content: change.content, encoding: "base64" },
      });
      tree.push({ path: change.path, mode: change.mode, type: "blob", sha: blob.sha });
    }
    for (const del of normalizedDeletions) {
      tree.push({ path: del, mode: "100644", type: "blob", sha: null });
    }
    const newTree = await ghJson(token, `/repos/${repo}/git/trees`, {
      method: "POST",
      json: { base_tree: baseTree, tree },
    });
    const newCommit = await ghJson(token, `/repos/${repo}/git/commits`, {
      method: "POST",
      json: { message, tree: newTree.sha, parents: [headSha] },
    });
    await ghJson(token, `/repos/${repo}/git/refs/heads/${refPath}`, {
      method: "PATCH",
      json: { sha: newCommit.sha, force: false },
    });
    return json({
      ok: true,
      repo,
      branch,
      sha: newCommit.sha,
      tree_sha: newTree.sha,
      files: normalizedChanges.length,
      deletions: normalizedDeletions.length,
      html_url: `https://github.com/${repo}/commit/${newCommit.sha}`,
    });
  }

  if (path === "/api/git/repos" && method === "POST") {
    const body = await readJsonBody(request);
    const name = String(body.name || "").trim();
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(name)) throw httpError(400, "invalid_name", "Repository name is not valid");
    const data = await ghJson(token, "/user/repos", {
      method: "POST",
      json: {
        name,
        private: Boolean(body.private),
        description: String(body.description || "").slice(0, 350),
        auto_init: false,
      },
    });
    return json({
      ok: true,
      full_name: data.full_name,
      html_url: data.html_url,
      default_branch: data.default_branch || "main",
      private: Boolean(data.private),
    });
  }

  return json({ ok: false, error: "not_found", message: "Unknown Git API endpoint" }, 404);
}

/* ============================================================
   Worker entry
   ============================================================ */
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/push/doorbell") {
      if (request.method !== "POST") return json({ ok: false, error: "POST only" }, 405);
      return doorbell(request);
    }
    if (url.pathname === "/api/push/health") {
      return json({ ok: true, doorbell: true, storesKeys: false });
    }
    if (url.pathname === "/api/git" || url.pathname.startsWith("/api/git/")) {
      try {
        const response = await handleGit(request, env, url);
        if (response) return response;
        return json({ ok: false, error: "not_found", message: "Unknown Git API endpoint" }, 404);
      } catch (err) {
        return json({ ok: false, error: "git_error", message: (err && err.message) || "Git request failed" }, 500);
      }
    }
    if (url.pathname.startsWith("/api/")) {
      return json({ ok: false, error: "not_found", message: "Unknown API endpoint" }, 404);
    }
    const wantsApp = url.pathname === "/" || url.pathname === "/index.html";
    const upstream = await env.ASSETS.fetch(request);
    if (!wantsApp) return upstream;
    const headers = new Headers(upstream.headers);
    headers.set("content-type", "text/html; charset=utf-8");
    headers.set("cross-origin-opener-policy", "same-origin");
    headers.set("cross-origin-embedder-policy", "require-corp");
    headers.set("cross-origin-resource-policy", "cross-origin");
    headers.set("cache-control", "no-cache");
    return new Response(upstream.body, { status: upstream.status, headers });
  },
};
