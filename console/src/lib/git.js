/* Browser-side Git state client.
 *
 * Talks directly to the GitHub REST API (https://api.github.com) from the
 * browser using a user-supplied personal access token stored only in this
 * browser's localStorage. There is no Worker, OAuth redirect, cookie or
 * backend proxy: every request carries the token as a Bearer header and the
 * repository target comes from the local configuration. */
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
export const GIT_API = "https://api.github.com";
export const GIT_STORAGE_KEY = "lenslite.git.v1";
export const DEFAULT_GIT_REPO = "Sylchi/lenslite";
export const DEFAULT_GIT_BRANCH = "main";
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const enc = new TextEncoder();
const dec = new TextDecoder();

const [gitInfo, setGitInfo] = createSignal(null);
const [gitBusy, setGitBusy] = createSignal(false);
export { gitInfo, gitBusy };
const [gitConfig, setGitConfig] = createSignal(readGitConfig());
export { gitConfig };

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
function readGitConfig() {
    try {
        const raw = typeof localStorage !== "undefined" ? localStorage.getItem(GIT_STORAGE_KEY) : null;
        if (!raw)
            return { v: 1, token: "", repo: DEFAULT_GIT_REPO, branch: DEFAULT_GIT_BRANCH, login: "", name: "", avatarUrl: "", connectedAt: 0, scope: "" };
        const data = JSON.parse(raw);
        const token = typeof data.token === "string" ? data.token.trim() : "";
        const repo = REPO_RE.test(String(data.repo || "").trim()) ? String(data.repo).trim() : DEFAULT_GIT_REPO;
        const branchRaw = String(data.branch || "").trim();
        const branch = branchRaw && !branchRaw.split("/").some((p) => !p || p === "." || p === "..") ? branchRaw : DEFAULT_GIT_BRANCH;
        return {
            v: 1,
            token,
            repo,
            branch,
            login: typeof data.login === "string" ? data.login : "",
            name: typeof data.name === "string" ? data.name : "",
            avatarUrl: typeof data.avatarUrl === "string" ? data.avatarUrl : "",
            connectedAt: Number(data.connectedAt) || 0,
            scope: typeof data.scope === "string" ? data.scope : "",
        };
    }
    catch {
        return { v: 1, token: "", repo: DEFAULT_GIT_REPO, branch: DEFAULT_GIT_BRANCH, login: "", name: "", avatarUrl: "", connectedAt: 0, scope: "" };
    }
}
function writeGitConfig(cfg) {
    const next = { ...cfg, v: 1 };
    setGitConfig(next);
    try {
        if (typeof localStorage !== "undefined") {
            if (next.token || next.login || next.connectedAt)
                localStorage.setItem(GIT_STORAGE_KEY, JSON.stringify(next));
            else
                localStorage.removeItem(GIT_STORAGE_KEY);
        }
    }
    catch {
        /* storage may be blocked; the in-memory configuration still works */
    }
    return next;
}
function configFor(repo, branch) {
    const cfg = gitConfig();
    const r = String(repo || cfg.repo || DEFAULT_GIT_REPO).trim();
    const b = String(branch || cfg.branch || DEFAULT_GIT_BRANCH).trim();
    return { ...cfg, repo: r, branch: b };
}
function requireToken(cfg) {
    const token = String(cfg.token || "").trim();
    if (!token)
        throw new GitApiError("Add a GitHub personal access token to connect.", "not_connected", 401);
    return token;
}
async function readJson(res) {
    const text = await res.text();
    if (!text)
        return null;
    try {
        return JSON.parse(text);
    }
    catch {
        return { message: text.slice(0, 200) };
    }
}
function ghHeaders(token, extra = {}) {
    const headers = {
        accept: "application/vnd.github+json",
        authorization: "Bearer " + token,
        "x-github-api-version": "2022-11-28",
        ...extra,
    };
    return headers;
}
async function ghFetch(token, path, opts = {}) {
    const headers = ghHeaders(token, opts.headers || {});
    let body = opts.body;
    if (opts.json !== undefined) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(opts.json);
    }
    let res;
    try {
        res = await fetch(GIT_API + path, { method: opts.method || "GET", headers, body, cache: "no-store" });
    }
    catch (err) {
        throw new GitApiError(err && err.message ? err.message : "Network error", "network_error", 0);
    }
    return res;
}
function errorFromResponse(res, data, fallback) {
    const message = (data && (data.message || data.error)) || fallback || "GitHub request failed (HTTP " + res.status + ")";
    const code = res.status === 401 ? "unauthorized" : res.status === 403 ? "forbidden" : res.status === 404 ? "not_found" : (data && data.error) || "github_error";
    return new GitApiError(message, code, res.status);
}
async function ghJson(token, path, opts = {}) {
    const res = await ghFetch(token, path, opts);
    const data = await readJson(res);
    if (!res.ok)
        throw errorFromResponse(res, data, opts.label ? opts.label + " failed (HTTP " + res.status + ")" : null);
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
function parseRepo(input, cfg = configFor()) {
    const repo = String(input || cfg.repo || "").trim();
    if (!REPO_RE.test(repo))
        throw new GitApiError("Repository must be owner/name", "invalid_repo", 400);
    return repo;
}
function normalizeRepoPath(input) {
    const path = String(input || "").replace(/^\/+/, "");
    if (!path || path.length > 1024)
        throw new GitApiError("A repository path is required", "invalid_path", 400);
    const parts = path.split("/");
    if (parts.some((p) => !p || p === "." || p === ".." || p.includes("\\")))
        throw new GitApiError("Repository path is not valid", "invalid_path", 400);
    return path;
}
function encodePath(path) {
    return path.split("/").map(encodeURIComponent).join("/");
}
function contentTypeForPath(path) {
    const lower = String(path || "").toLowerCase();
    if (lower.endsWith(".wasm")) return "application/wasm";
    if (lower.endsWith(".json")) return "application/json; charset=utf-8";
    if (lower.endsWith(".md")) return "text/markdown; charset=utf-8";
    if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return "application/yaml; charset=utf-8";
    if (lower.endsWith(".txt") || lower.endsWith(".log")) return "text/plain; charset=utf-8";
    if (/\.(ts|tsx|js|mjs|cjs|rs|toml|css|html|sh)$/.test(lower)) return "text/plain; charset=utf-8";
    return "application/octet-stream";
}

/** Validate the locally stored token against GitHub and publish session info. */
export async function refreshGitSession() {
    setGitBusy(true);
    try {
        const cfg = readGitConfig();
        setGitConfig(cfg);
        const base = { configured: Boolean(cfg.token), repo: cfg.repo, branch: cfg.branch, login: cfg.login || "", name: cfg.name || cfg.login || "", avatarUrl: cfg.avatarUrl || "", scope: cfg.scope || "", connectedAt: cfg.connectedAt || 0, expiresAt: null, canRefresh: false };
        if (!cfg.token) {
            const fallback = { ...base, connected: false, message: "Add a GitHub personal access token to connect." };
            setGitInfo(fallback);
            return fallback;
        }
        let res;
        try {
            res = await fetch(GIT_API + "/user", { headers: ghHeaders(cfg.token, { accept: "application/vnd.github+json" }), cache: "no-store" });
        }
        catch (err) {
            const fallback = { ...base, configured: false, connected: false, message: err && err.message ? err.message : "GitHub is unreachable (check network or CORS)" };
            setGitInfo(fallback);
            return fallback;
        }
        const data = await readJson(res);
        if (!res.ok) {
            const expired = res.status === 401 || res.status === 403;
            const fallback = { ...base, connected: false, expired, message: (data && data.message) || (expired ? "GitHub rejected the access token (HTTP " + res.status + ")." : "GitHub session check failed (HTTP " + res.status + ").") };
            setGitInfo(fallback);
            return fallback;
        }
        const login = data && typeof data.login === "string" ? data.login : cfg.login || "github-user";
        const next = writeGitConfig({
            ...cfg,
            login,
            name: (data && typeof data.name === "string" && data.name) || login,
            avatarUrl: (data && typeof data.avatar_url === "string" && data.avatar_url) || cfg.avatarUrl || "",
            connectedAt: cfg.connectedAt || Date.now(),
        });
        const info = {
            configured: true,
            connected: true,
            repo: next.repo,
            branch: next.branch,
            login: next.login,
            name: next.name || next.login,
            avatarUrl: next.avatarUrl || "",
            scope: next.scope || "repo",
            connectedAt: next.connectedAt,
            expiresAt: null,
            canRefresh: false,
            storage: "localStorage",
        };
        setGitInfo(info);
        return info;
    }
    finally {
        setGitBusy(false);
    }
}

/** Save the browser-local token/repository configuration and validate it. */
export async function saveGitConfig(input = {}) {
    const current = readGitConfig();
    const token = input.token !== undefined ? String(input.token || "").trim() : current.token;
    const repo = input.repo !== undefined ? String(input.repo || "").trim() : current.repo;
    const branch = input.branch !== undefined ? String(input.branch || "").trim() : current.branch;
    if (!REPO_RE.test(repo))
        throw new GitApiError("Repository must be owner/name", "invalid_repo", 400);
    if (branch && branch.split("/").some((p) => !p || p === "." || p === ".."))
        throw new GitApiError("Branch name is not valid", "invalid_branch", 400);
    writeGitConfig({
        ...current,
        token,
        repo,
        branch: branch || DEFAULT_GIT_BRANCH,
        login: token && token === current.token ? current.login : "",
        name: token && token === current.token ? current.name : "",
        avatarUrl: token && token === current.token ? current.avatarUrl : "",
        connectedAt: token && token === current.token ? current.connectedAt : 0,
    });
    return refreshGitSession();
}

export async function gitLogout() {
    const cfg = readGitConfig();
    writeGitConfig({
        ...cfg,
        token: "",
        login: "",
        name: "",
        avatarUrl: "",
        scope: "",
        connectedAt: 0,
    });
    return refreshGitSession();
}

async function resolveCommitSha(token, repo, ref) {
    const value = String(ref || "").trim();
    if (/^[0-9a-f]{40}$/i.test(value))
        return value;
    if (!value)
        throw new GitApiError("A branch or commit is required", "missing_ref", 400);
    for (const prefix of ["heads", "tags"]) {
        const res = await ghFetch(token, `/repos/${repo}/git/ref/${prefix}/${encodePath(value)}`);
        if (res.ok) {
            const data = await readJson(res);
            if (data && data.object && typeof data.object.sha === "string")
                return data.object.sha;
        }
    }
    const res = await ghFetch(token, `/repos/${repo}/commits/${encodeURIComponent(value)}`);
    if (res.ok) {
        const data = await readJson(res);
        if (data && typeof data.sha === "string")
            return data.sha;
    }
    throw new GitApiError("Git ref not found: " + value, "ref_not_found", 404);
}

export async function gitRepo(repo) {
    const cfg = configFor(repo);
    const token = requireToken(cfg);
    const full = parseRepo(cfg.repo, cfg);
    const data = await ghJson(token, `/repos/${full}`);
    return {
        ok: true,
        full_name: data.full_name,
        owner: data.owner && data.owner.login,
        name: data.name,
        private: Boolean(data.private),
        description: data.description || "",
        default_branch: data.default_branch || cfg.branch,
        html_url: data.html_url,
        pushed_at: data.pushed_at,
        updated_at: data.updated_at,
        size: data.size,
        permissions: data.permissions || null,
    };
}

export async function gitTree(ref, repo) {
    const cfg = configFor(repo);
    const token = requireToken(cfg);
    const full = parseRepo(cfg.repo, cfg);
    const r = String(ref || cfg.branch || DEFAULT_GIT_BRANCH);
    let sha;
    try {
        sha = await resolveCommitSha(token, full, r);
    }
    catch (err) {
        // Empty repositories have no refs yet.
        try {
            const info = await ghJson(token, `/repos/${full}`);
            if (info && info.size === 0)
                return { ok: true, repo: full, ref: r, sha: null, tree_sha: null, empty: true, truncated: false, entries: [] };
        }
        catch { /* keep original error */ }
        throw err;
    }
    const commit = await ghJson(token, `/repos/${full}/git/commits/${sha}`);
    const tree = await ghJson(token, `/repos/${full}/git/trees/${commit.tree.sha}?recursive=1`);
    return {
        ok: true,
        repo: full,
        ref: r,
        sha,
        tree_sha: commit.tree.sha,
        empty: false,
        truncated: Boolean(tree.truncated),
        message: commit.message || "",
        entries: (tree.tree || []).map((e) => ({ path: e.path, mode: e.mode, type: e.type, size: e.size || 0, sha: e.sha })),
    };
}

export async function gitCommits(branch, repo, perPage = 20) {
    const cfg = configFor(repo, branch);
    const token = requireToken(cfg);
    const full = parseRepo(cfg.repo, cfg);
    const b = String(cfg.branch || DEFAULT_GIT_BRANCH);
    const per = Math.max(1, Math.min(100, parseInt(perPage || "20", 10) || 20));
    const list = await ghJson(token, `/repos/${full}/commits?sha=${encodeURIComponent(b)}&per_page=${per}`);
    return {
        ok: true,
        repo: full,
        branch: b,
        commits: (Array.isArray(list) ? list : []).map((c) => ({
            sha: c.sha,
            message: (c.commit && c.commit.message) || "",
            title: String((c.commit && c.commit.message) || "").split("\n")[0],
            author: (c.author && c.author.login) || (c.commit && c.commit.author && c.commit.author.name) || "",
            date: (c.commit && c.commit.author && c.commit.author.date) || null,
            html_url: c.html_url || "",
        })),
    };
}

export async function gitReadFileBytes(path, ref, repo) {
    const cfg = configFor(repo);
    const token = requireToken(cfg);
    const full = parseRepo(cfg.repo, cfg);
    const filePath = normalizeRepoPath(path);
    const r = String(ref || cfg.branch || DEFAULT_GIT_BRANCH);
    const sha = await resolveCommitSha(token, full, r);
    const res = await ghFetch(token, `/repos/${full}/contents/${encodePath(filePath)}?ref=${encodeURIComponent(sha)}`, {
        headers: { accept: "application/vnd.github.raw+json" },
    });
    if (!res.ok) {
        const data = await readJson(res);
        const message = (data && (data.message || data.error)) || "GitHub file request failed (HTTP " + res.status + ")";
        throw new GitApiError(message, res.status === 404 ? "file_not_found" : "file_error", res.status === 404 ? 404 : 502);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    return {
        bytes,
        commit: sha,
        contentType: contentTypeForPath(filePath),
        path: filePath,
    };
}

export async function gitReadFileText(path, ref, repo) {
    const file = await gitReadFileBytes(path, ref, repo);
    return { text: dec.decode(file.bytes), commit: file.commit };
}

export async function gitCommit(opts = {}) {
    const cfg = configFor(opts.repo, opts.branch);
    const token = requireToken(cfg);
    const full = parseRepo(cfg.repo, cfg);
    const branch = String(opts.branch || cfg.branch || DEFAULT_GIT_BRANCH).trim() || DEFAULT_GIT_BRANCH;
    if (!branch || branch.split("/").some((p) => !p || p === "." || p === ".."))
        throw new GitApiError("Branch name is not valid", "invalid_branch", 400);
    const message = String(opts.message || "").trim();
    if (!message)
        throw new GitApiError("A commit message is required", "missing_message", 400);
    const changesIn = Array.isArray(opts.changes) ? opts.changes : [];
    const deletionsIn = Array.isArray(opts.deletions) ? opts.deletions : [];
    if (!changesIn.length && !deletionsIn.length)
        throw new GitApiError("At least one file change is required", "empty_commit", 400);
    if (changesIn.length > 200)
        throw new GitApiError("At most 200 file changes per commit", "too_many_changes", 400);
    const utf8ToBase64 = (text) => {
        const bytes = enc.encode(text);
        let bin = "";
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk)
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        return btoa(bin);
    };
    const normalizedChanges = changesIn.map((c) => {
        const filePath = normalizeRepoPath(c && c.path);
        const encoding = c && c.encoding === "base64" ? "base64" : "utf8";
        let content;
        if (encoding === "base64") {
            const raw = String((c && c.content) || "");
            if (!/^[A-Za-z0-9+/=\s_-]*$/.test(raw))
                throw new GitApiError("File content is not base64: " + filePath, "invalid_base64", 400);
            content = raw.replace(/\s+/g, "");
        }
        else {
            content = utf8ToBase64(String((c && c.content) || ""));
        }
        const mode = c && c.mode === "100755" ? "100755" : c.mode === "120000" ? "120000" : "100644";
        return { path: filePath, content, mode };
    });
    const deletions = deletionsIn.map((p) => normalizeRepoPath(p));
    const refPath = encodePath(branch);
    const head = await ghJson(token, `/repos/${full}/git/ref/heads/${refPath}`);
    const headSha = head && head.object && head.object.sha;
    if (!headSha)
        throw new GitApiError("GitHub returned no head commit for " + branch, "bad_ref", 502);
    const headCommit = await ghJson(token, `/repos/${full}/git/commits/${headSha}`);
    const baseTree = headCommit && headCommit.tree && headCommit.tree.sha;
    if (!baseTree)
        throw new GitApiError("GitHub returned no tree for " + headSha, "bad_tree", 502);
    const tree = [];
    for (const change of normalizedChanges) {
        const blob = await ghJson(token, `/repos/${full}/git/blobs`, {
            method: "POST",
            json: { content: change.content, encoding: "base64" },
        });
        tree.push({ path: change.path, mode: change.mode, type: "blob", sha: blob.sha });
    }
    for (const del of deletions) {
        tree.push({ path: del, mode: "100644", type: "blob", sha: null });
    }
    const newTree = await ghJson(token, `/repos/${full}/git/trees`, {
        method: "POST",
        json: { base_tree: baseTree, tree },
    });
    const newCommit = await ghJson(token, `/repos/${full}/git/commits`, {
        method: "POST",
        json: { message, tree: newTree.sha, parents: [headSha] },
    });
    await ghJson(token, `/repos/${full}/git/refs/heads/${refPath}`, {
        method: "PATCH",
        json: { sha: newCommit.sha, force: false },
    });
    return {
        ok: true,
        repo: full,
        branch,
        sha: newCommit.sha,
        tree_sha: newTree.sha,
        files: normalizedChanges.length,
        deletions: deletions.length,
        html_url: `https://github.com/${full}/commit/${newCommit.sha}`,
    };
}

export async function gitCreateRepo(opts = {}) {
    const cfg = configFor();
    const token = requireToken(cfg);
    const name = String(opts.name || "").trim();
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(name))
        throw new GitApiError("Repository name is not valid", "invalid_name", 400);
    const data = await ghJson(token, "/user/repos", {
        method: "POST",
        json: {
            name,
            private: Boolean(opts.private),
            description: String(opts.description || "").slice(0, 350),
            auto_init: false,
        },
    });
    return {
        ok: true,
        full_name: data.full_name,
        html_url: data.html_url,
        default_branch: data.default_branch || "main",
        private: Boolean(data.private),
    };
}

/** Initialize Git session state from the browser-local token config. */
export async function initGit() {
    return refreshGitSession();
}
