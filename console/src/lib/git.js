/* Browser-side Git state client.
 *
 * GitHub OAuth is completed by the Vision Worker; the access token lives in
 * an AES-GCM sealed HttpOnly cookie scoped to /api/git and is never readable
 * from JavaScript. Every call below goes to the same-origin Worker, which
 * talks to GitHub with that cookie and keeps no server-side session state. */
import { createSignal } from "solid-js";
export class GitApiError extends Error {
    code;
    status;
    constructor(message, code = "git_error", status = 0) {
        super(message);
        this.name = "GitApiError";
        this.code = code;
        this.status = status;
    }
}
const [gitInfo, setGitInfo] = createSignal(null);
const [gitBusy, setGitBusy] = createSignal(false);
export { gitInfo, gitBusy };
const enc = new TextEncoder();
const dec = new TextDecoder();
export function bytesToBase64(bytes) {
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
}
export function base64ToBytes(value) {
    const bin = atob(value);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++)
        out[i] = bin.charCodeAt(i);
    return out;
}
async function readJson(res) {
    const text = await res.text();
    if (!text)
        return null;
    try {
        return JSON.parse(text);
    }
    catch {
        return { ok: false, error: "invalid_response", message: text.slice(0, 200) };
    }
}
export async function refreshGitSession() {
    setGitBusy(true);
    try {
        const res = await fetch("/api/git/session", { credentials: "same-origin", cache: "no-store" });
        const data = await readJson(res);
        if (!res.ok || !data || typeof data !== "object" || data.error === "invalid_response") {
            const fallback = {
                configured: false,
                connected: false,
                repo: "",
                branch: "main",
                message: res.ok ? "Git API returned an unexpected response" : "Git API unavailable (HTTP " + res.status + ")",
            };
            setGitInfo(fallback);
            return fallback;
        }
        const info = data;
        setGitInfo(info);
        return info;
    }
    catch (err) {
        const fallback = {
            configured: false,
            connected: false,
            repo: "",
            branch: "main",
            message: err && err.message ? err.message : "Git API unavailable",
        };
        setGitInfo(fallback);
        return fallback;
    }
    finally {
        setGitBusy(false);
    }
}
/** Start the Worker OAuth redirect flow. `returnTo` must be a same-origin path. */
export function startGitOAuth(returnTo) {
    const target = returnTo || location.pathname + location.search + location.hash || "/";
    location.href = "/api/git/oauth/start?return_to=" + encodeURIComponent(target);
}
export async function gitLogout() {
    await fetch("/api/git/logout", { method: "POST", credentials: "same-origin", headers: { origin: location.origin } });
    await refreshGitSession();
}
async function gitJson(path, init = {}) {
    const headers = { ...init.headers };
    if (init.body && !headers["content-type"])
        headers["content-type"] = "application/json";
    let res;
    try {
        res = await fetch("/api/git" + path, {
            credentials: "same-origin",
            cache: "no-store",
            ...init,
            headers,
        });
    }
    catch (err) {
        throw new GitApiError(err && err.message ? err.message : "Network error", "network_error", 0);
    }
    const data = await readJson(res);
    if (!res.ok || (data && data.ok === false)) {
        const message = (data && (data.message || data.error)) || "Git request failed (HTTP " + res.status + ")";
        const code = (data && data.error) || "request_failed";
        if (res.status === 401)
            void refreshGitSession();
        throw new GitApiError(message, code, res.status);
    }
    return data;
}
function qs(params) {
    const out = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null && v !== "")
            out.set(k, String(v));
    }
    const s = out.toString();
    return s ? "?" + s : "";
}
export function gitRepo(repo) {
    return gitJson("/repo" + qs({ repo }));
}
export function gitTree(ref, repo) {
    return gitJson("/tree" + qs({ ref, repo }));
}
export function gitCommits(branch, repo, perPage = 20) {
    return gitJson("/commits" + qs({ branch, repo, per_page: perPage }));
}
export async function gitReadFileBytes(path, ref, repo) {
    const url = "/api/git/file" + qs({ path, ref, repo });
    let res;
    try {
        res = await fetch(url, { credentials: "same-origin", cache: "no-store" });
    }
    catch (err) {
        throw new GitApiError(err && err.message ? err.message : "Network error", "network_error", 0);
    }
    if (!res.ok) {
        const data = await readJson(res);
        if (res.status === 401)
            void refreshGitSession();
        throw new GitApiError((data && (data.message || data.error)) || "Could not read " + path + " (HTTP " + res.status + ")", (data && data.error) || "file_error", res.status);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    return {
        bytes,
        commit: res.headers.get("x-git-commit") || "",
        contentType: res.headers.get("content-type") || "application/octet-stream",
        path: res.headers.get("x-git-path") || path,
    };
}
export async function gitReadFileText(path, ref, repo) {
    const file = await gitReadFileBytes(path, ref, repo);
    return { text: dec.decode(file.bytes), commit: file.commit };
}
export function gitCommit(opts) {
    const changes = opts.changes.map((c) => {
        if (typeof c.content === "string") {
            return { path: c.path, content: c.content, encoding: c.encoding || "utf8", ...(c.mode ? { mode: c.mode } : {}) };
        }
        return { path: c.path, content: bytesToBase64(c.content), encoding: "base64", ...(c.mode ? { mode: c.mode } : {}) };
    });
    return gitJson("/commit", {
        method: "POST",
        headers: { origin: location.origin },
        body: JSON.stringify({
            message: opts.message,
            branch: opts.branch,
            repo: opts.repo,
            changes,
            deletions: opts.deletions || [],
        }),
    });
}
export function gitCreateRepo(opts) {
    return gitJson("/repos", {
        method: "POST",
        headers: { origin: location.origin },
        body: JSON.stringify(opts),
    });
}
/** Read OAuth return query params (?git=connected / ?git=error) once after boot. */
export async function initGit() {
    const params = new URLSearchParams(location.search);
    const result = params.get("git");
    const error = params.get("git_error");
    const detail = params.get("git_error_detail");
    const info = await refreshGitSession();
    if (result || error) {
        params.delete("git");
        params.delete("git_error");
        params.delete("git_error_detail");
        const query = params.toString();
        const next = location.pathname + (query ? "?" + query : "") + location.hash;
        try {
            history.replaceState(null, "", next);
        }
        catch {
            /* ignore */
        }
        if (result === "connected" && info && info.connected) {
            const mod = await import("./toast");
            mod.toast("GitHub connected as " + (info.login || "user") + " (" + info.repo + ")", "ok");
        }
        else if (result === "error" || error) {
            const mod = await import("./toast");
            mod.toast("GitHub sign-in failed: " + (error || "unknown") + (detail ? " — " + detail : ""), "err");
        }
    }
}
