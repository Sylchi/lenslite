/* Browser-side Git state client.
 *
 * GitHub OAuth is completed by the LensLite Worker; the access token lives in
 * an AES-GCM sealed HttpOnly cookie scoped to /api/git and is never readable
 * from JavaScript. Every call below goes to the same-origin Worker, which
 * talks to GitHub with that cookie and keeps no server-side session state. */
import { createSignal } from "solid-js";

export type GitSessionInfo = {
  configured: boolean;
  connected: boolean;
  login?: string;
  name?: string;
  avatarUrl?: string;
  scope?: string;
  repo: string;
  branch: string;
  connectedAt?: number;
  expiresAt?: number | null;
  canRefresh?: boolean;
  expired?: boolean;
  message?: string;
  oauthStart?: string;
};

export type GitTreeEntry = {
  path: string;
  mode: string;
  type: string;
  size: number;
  sha: string;
};

export type GitTree = {
  ok: true;
  repo: string;
  ref: string;
  sha: string | null;
  tree_sha: string | null;
  empty: boolean;
  truncated: boolean;
  message?: string;
  entries: GitTreeEntry[];
};

export type GitCommitSummary = {
  sha: string;
  message: string;
  title: string;
  author: string;
  date: string | null;
  html_url: string;
};

export type GitRepoInfo = {
  full_name: string;
  owner: string;
  name: string;
  private: boolean;
  description: string;
  default_branch: string;
  html_url: string;
  pushed_at: string | null;
  updated_at: string | null;
  size: number;
};

export type GitCommitChange = {
  path: string;
  content: string | Uint8Array;
  encoding?: "utf8" | "base64";
  mode?: string;
};

export type GitCommitResult = {
  ok: true;
  repo: string;
  branch: string;
  sha: string;
  tree_sha: string;
  files: number;
  deletions: number;
  html_url: string;
};

export class GitApiError extends Error {
  code: string;
  status: number;
  constructor(message: string, code = "git_error", status = 0) {
    super(message);
    this.name = "GitApiError";
    this.code = code;
    this.status = status;
  }
}

const [gitInfo, setGitInfo] = createSignal<GitSessionInfo | null>(null);
const [gitBusy, setGitBusy] = createSignal(false);

export { gitInfo, gitBusy };

const enc = new TextEncoder();
const dec = new TextDecoder();

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk) as unknown as number[]);
  }
  return btoa(bin);
}

export function base64ToBytes(value: string): Uint8Array {
  const bin = atob(value);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function readJson(res: Response): Promise<any> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { ok: false, error: "invalid_response", message: text.slice(0, 200) };
  }
}

export async function refreshGitSession(): Promise<GitSessionInfo | null> {
  setGitBusy(true);
  try {
    const res = await fetch("/api/git/session", { credentials: "same-origin", cache: "no-store" });
    const data = await readJson(res);
    if (!res.ok || !data || typeof data !== "object" || data.error === "invalid_response") {
      const fallback: GitSessionInfo = {
        configured: false,
        connected: false,
        repo: "",
        branch: "main",
        message: res.ok ? "Git API returned an unexpected response" : "Git API unavailable (HTTP " + res.status + ")",
      };
      setGitInfo(fallback);
      return fallback;
    }
    const info = data as GitSessionInfo;
    setGitInfo(info);
    return info;
  } catch (err: any) {
    const fallback: GitSessionInfo = {
      configured: false,
      connected: false,
      repo: "",
      branch: "main",
      message: err && err.message ? err.message : "Git API unavailable",
    };
    setGitInfo(fallback);
    return fallback;
  } finally {
    setGitBusy(false);
  }
}

/** Start the Worker OAuth redirect flow. `returnTo` must be a same-origin path. */
export function startGitOAuth(returnTo?: string) {
  const target = returnTo || location.pathname + location.search + location.hash || "/";
  location.href = "/api/git/oauth/start?return_to=" + encodeURIComponent(target);
}

export async function gitLogout(): Promise<void> {
  await fetch("/api/git/logout", { method: "POST", credentials: "same-origin", headers: { origin: location.origin } });
  await refreshGitSession();
}

async function gitJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.body && !headers["content-type"]) headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await fetch("/api/git" + path, {
      credentials: "same-origin",
      cache: "no-store",
      ...init,
      headers,
    });
  } catch (err: any) {
    throw new GitApiError(err && err.message ? err.message : "Network error", "network_error", 0);
  }
  const data = await readJson(res);
  if (!res.ok || (data && data.ok === false)) {
    const message = (data && (data.message || data.error)) || "Git request failed (HTTP " + res.status + ")";
    const code = (data && data.error) || "request_failed";
    if (res.status === 401) void refreshGitSession();
    throw new GitApiError(message, code, res.status);
  }
  return data as T;
}

function qs(params: Record<string, string | number | undefined | null>): string {
  const out = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") out.set(k, String(v));
  }
  const s = out.toString();
  return s ? "?" + s : "";
}

export function gitRepo(repo?: string): Promise<GitRepoInfo> {
  return gitJson<GitRepoInfo>("/repo" + qs({ repo }));
}

export function gitTree(ref?: string, repo?: string): Promise<GitTree> {
  return gitJson<GitTree>("/tree" + qs({ ref, repo }));
}

export function gitCommits(branch?: string, repo?: string, perPage = 20): Promise<{ ok: true; repo: string; branch: string; commits: GitCommitSummary[] }> {
  return gitJson("/commits" + qs({ branch, repo, per_page: perPage }));
}

export async function gitReadFileBytes(path: string, ref?: string, repo?: string): Promise<{ bytes: Uint8Array; commit: string; contentType: string; path: string }> {
  const url = "/api/git/file" + qs({ path, ref, repo });
  let res: Response;
  try {
    res = await fetch(url, { credentials: "same-origin", cache: "no-store" });
  } catch (err: any) {
    throw new GitApiError(err && err.message ? err.message : "Network error", "network_error", 0);
  }
  if (!res.ok) {
    const data = await readJson(res);
    if (res.status === 401) void refreshGitSession();
    throw new GitApiError(
      (data && (data.message || data.error)) || "Could not read " + path + " (HTTP " + res.status + ")",
      (data && data.error) || "file_error",
      res.status,
    );
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  return {
    bytes,
    commit: res.headers.get("x-git-commit") || "",
    contentType: res.headers.get("content-type") || "application/octet-stream",
    path: res.headers.get("x-git-path") || path,
  };
}

export async function gitReadFileText(path: string, ref?: string, repo?: string): Promise<{ text: string; commit: string }> {
  const file = await gitReadFileBytes(path, ref, repo);
  return { text: dec.decode(file.bytes), commit: file.commit };
}

export function gitCommit(opts: {
  message: string;
  branch?: string;
  repo?: string;
  changes: GitCommitChange[];
  deletions?: string[];
}): Promise<GitCommitResult> {
  const changes = opts.changes.map((c) => {
    if (typeof c.content === "string") {
      return { path: c.path, content: c.content, encoding: c.encoding || "utf8", ...(c.mode ? { mode: c.mode } : {}) };
    }
    return { path: c.path, content: bytesToBase64(c.content), encoding: "base64", ...(c.mode ? { mode: c.mode } : {}) };
  });
  return gitJson<GitCommitResult>("/commit", {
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

export function gitCreateRepo(opts: { name: string; private?: boolean; description?: string }): Promise<{ ok: true; full_name: string; html_url: string; default_branch: string; private: boolean }> {
  return gitJson("/repos", {
    method: "POST",
    headers: { origin: location.origin },
    body: JSON.stringify(opts),
  });
}

/** Read OAuth return query params (?git=connected / ?git=error) once after boot. */
export async function initGit(): Promise<void> {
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
    } catch {
      /* ignore */
    }
    if (result === "connected" && info && info.connected) {
      const mod = await import("./toast");
      mod.toast("GitHub connected as " + (info.login || "user") + " (" + info.repo + ")", "ok");
    } else if (result === "error" || error) {
      const mod = await import("./toast");
      mod.toast("GitHub sign-in failed: " + (error || "unknown") + (detail ? " — " + detail : ""), "err");
    }
  }
}
