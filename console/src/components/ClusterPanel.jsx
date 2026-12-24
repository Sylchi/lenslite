import { For, Show, createSignal } from "solid-js";
import { S } from "@/lib/store";
import {
    joinClusterWithToken, createClusterToken, revokeClusterToken,
    refreshClusterStatus, restartClusterNodeFresh,
} from "@/lib/cluster-browser";
import { confirmAction } from "@/lib/ui";
import { toast } from "@/lib/toast";
import { copyText, ago } from "@/lib/core";
import { CardBox, Chip, inputCls, selectCls, labelCls, HelpPopover } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Server, RefreshCw, KeyRound, LogIn, Copy, Trash2, ShieldAlert, Wifi, WifiOff, RotateCcw, Users } from "lucide-solid";

const STATE_TONE = {
    "control-plane": "border-emerald-500/30 bg-emerald-500/10 text-emerald-200",
    worker: "border-sky-500/30 bg-sky-500/10 text-sky-200",
    reconnecting: "border-amber-500/30 bg-amber-500/10 text-amber-200",
    joining: "border-amber-500/30 bg-amber-500/10 text-amber-200",
    idle: "border-border bg-secondary/40 text-muted-foreground",
    unauthorized: "border-red-500/30 bg-red-500/10 text-red-200",
    removed: "border-red-500/30 bg-red-500/10 text-red-200",
    conflict: "border-amber-500/30 bg-amber-500/10 text-amber-200",
    error: "border-red-500/30 bg-red-500/10 text-red-200",
    starting: "border-border bg-secondary/40 text-muted-foreground",
};

function prettyError(err) {
    if (!err)
        return "unknown error";
    return (err.message || String(err)) + (err.code ? " (" + err.code + ")" : "");
}

export function ClusterAgentPanel() {
    const [joinToken, setJoinToken] = createSignal("");
    const [joinRole, setJoinRole] = createSignal("control-plane");
    const [joining, setJoining] = createSignal(false);
    const [tokenRole, setTokenRole] = createSignal("worker");
    const [tokenTtl, setTokenTtl] = createSignal("900");
    const [tokenUses, setTokenUses] = createSignal("1");
    const [tokenLabel, setTokenLabel] = createSignal("");
    const [creating, setCreating] = createSignal(false);
    const [newToken, setNewToken] = createSignal(null);
    const [revoking, setRevoking] = createSignal("");
    const [busy, setBusy] = createSignal(false);

    const a = () => S.clusterAgent || {};
    const stateTone = () => STATE_TONE[a().state] || "border-border bg-secondary/40 text-muted-foreground";
    const clusterNodes = () => (a().nodes || []).filter((n) => n && n.id);
    const etcdTone = () => {
        const e = a().etcd;
        if (!e || !a().controlPlane) return "border-border bg-secondary/40 text-muted-foreground";
        return e.isLeader ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-200" : "border-sky-500/30 bg-sky-500/10 text-sky-200";
    };

    async function doJoin(e) {
        e.preventDefault();
        const token = joinToken().trim();
        if (!token) {
            toast("Paste a join token first", "warn");
            return;
        }
        if (joining()) return;
        setJoining(true);
        try {
            await joinClusterWithToken(token, { role: joinRole() });
            setJoinToken("");
            toast("Joined cluster as " + joinRole(), "ok");
        }
        catch (err) {
            toast("Join failed: " + prettyError(err), "err");
        }
        finally {
            setJoining(false);
        }
    }

    async function doCreateToken(e) {
        e.preventDefault();
        if (creating()) return;
        setCreating(true);
        try {
            const ttl = Math.max(30, Math.min(604800, parseInt(tokenTtl(), 10) || 900));
            const maxUses = Math.max(1, Math.min(1000, parseInt(tokenUses(), 10) || 1));
            const created = await createClusterToken({
                role: tokenRole(), ttlSeconds: ttl, maxUses, label: tokenLabel().trim(),
            });
            setNewToken(created);
            setTokenLabel("");
            toast("Join token created (shown once)", "ok");
        }
        catch (err) {
            toast("Could not create token: " + prettyError(err), "err");
        }
        finally {
            setCreating(false);
        }
    }

    async function revoke(id) {
        if (revoking()) return;
        setRevoking(id);
        try {
            await revokeClusterToken(id);
            if (newToken() && newToken().id === id) setNewToken(null);
            toast("Token revoked", "ok");
        }
        catch (err) {
            toast("Could not revoke token: " + prettyError(err), "err");
        }
        finally {
            setRevoking("");
        }
    }

    async function refresh() {
        if (busy()) return;
        setBusy(true);
        try {
            await refreshClusterStatus();
            toast("Cluster status refreshed", "ok");
        }
        catch (err) {
            toast("Refresh failed: " + prettyError(err), "err");
        }
        finally {
            setBusy(false);
        }
    }

    function askRestart() {
        confirmAction({
            title: "Restart as a new node",
            sub: a().nodeName || a().nodeId || "this tab",
            body: <>Stops this tab's etcd/worker node, clears its stored node state, generates a fresh node identity and starts again as a solo control-plane. Other tabs in the existing cluster are not affected.</>,
            confirmLabel: "Restart node",
            onConfirm: async () => {
                try {
                    await restartClusterNodeFresh();
                    toast("Started fresh node " + (S.clusterAgent.nodeId || ""), "ok");
                }
                catch (err) {
                    toast("Restart failed: " + prettyError(err), "err");
                }
            },
        });
    }

    return (
      <CardBox title={<span class="flex items-center gap-2"><Server class="size-3.5 text-sky-400"/>Browser cluster node (etcd / Raft)</span>} bodyClass="p-3.5 space-y-3">
        <div class="flex flex-wrap items-center gap-1.5">
          <Badge variant="outline" class={"gap-1.5 text-[10px] " + stateTone()}>
            <span class="size-1.5 rounded-full bg-current" />{a().state || "starting"}
          </Badge>
          <Chip title="Local node id in this tab" class="font-mono text-[10.5px]">{a().nodeId || "—"}</Chip>
          <Chip title="Cluster id from etcd /lenslite/config" class="font-mono text-[10.5px]">{a().clusterId || "no cluster id yet"}</Chip>
          <Show when={a().controlPlane}>
            <Badge variant="outline" class={"text-[10px] " + etcdTone()}>
              etcd {a().etcd ? (a().etcd.isLeader ? "leader" : (a().etcd.state || "follower")) : "off"}
              <Show when={a().etcd}> · term {a().etcd.term} · commit {a().etcd.commitIndex}</Show>
            </Badge>
          </Show>
          <Show when={!a().controlPlane || a().state === "worker"}>
            <Badge variant="outline" class={"text-[10px] " + (a().worker?.healthy ? "border-sky-500/30 bg-sky-500/10 text-sky-200" : "border-amber-500/30 bg-amber-500/10 text-amber-200")}>
              worker lease {a().worker?.healthy ? "healthy" : (a().worker?.authFailed ? "rejected" : "reconnecting")}
            </Badge>
          </Show>
          <Badge variant="outline" class="text-[10px]">
            <Show when={a().transport === "isolated"} fallback={<><Wifi class="size-3"/> BroadcastChannel</>}>
              <WifiOff class="size-3"/> isolated tab
            </Show>
          </Badge>
          <span class="ml-auto flex flex-wrap items-center gap-1.5">
            <Chip title="Known control-plane / worker tabs on the cross-tab presence channel" class="text-[10.5px]">
              <Users class="size-3"/> {(a().peers || []).length} peer{(a().peers || []).length === 1 ? "" : "s"}
            </Chip>
            <Button variant="outline" size="sm" class="h-7 px-2 text-[11px]" disabled={busy()} onClick={() => void refresh()}>
              <RefreshCw class="size-3"/> Refresh
            </Button>
            <Button variant="outline" size="sm" class="h-7 px-2 text-[11px]" title="Stop this node and start as a new solo control-plane identity" onClick={askRestart}>
              <RotateCcw class="size-3"/> New identity
            </Button>
          </span>
        </div>

        <Show when={a().error}>
          <div class="flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-200" role="status">
            <ShieldAlert class="mt-0.5 size-3.5 shrink-0"/>
            <span class="min-w-0 break-words">{a().error}{a().errorCode ? " · " + a().errorCode : ""}</span>
          </div>
        </Show>

        <div class="grid gap-2 text-[11px] sm:grid-cols-2 xl:grid-cols-4">
          <div class="rounded-lg border border-border/70 bg-background/40 px-2.5 py-2">
            <div class="text-[10px] tracking-wide text-muted-foreground uppercase">Leader</div>
            <div class="mt-0.5 truncate font-mono text-[11px] text-foreground/90">{a().leaderId || "electing…"}{a().isLeader ? " (this tab)" : ""}</div>
          </div>
          <div class="rounded-lg border border-border/70 bg-background/40 px-2.5 py-2">
            <div class="text-[10px] tracking-wide text-muted-foreground uppercase">Raft members</div>
            <div class="mt-0.5 truncate font-mono text-[11px] text-foreground/90">{(a().members || []).join(", ") || "—"}</div>
          </div>
          <div class="rounded-lg border border-border/70 bg-background/40 px-2.5 py-2">
            <div class="text-[10px] tracking-wide text-muted-foreground uppercase">Etcd nodes / workers</div>
            <div class="mt-0.5 truncate font-mono text-[11px] text-foreground/90">{clusterNodes().length} node{clusterNodes().length === 1 ? "" : "s"} · {a().workerCount || 0} worker{(a().workerCount || 0) === 1 ? "" : "s"}</div>
          </div>
          <div class="rounded-lg border border-border/70 bg-background/40 px-2.5 py-2">
            <div class="text-[10px] tracking-wide text-muted-foreground uppercase">Liveness / snapshot</div>
            <div class="mt-0.5 truncate font-mono text-[11px] text-foreground/90">
              {a().controlPlane
                ? (a().lease?.healthy ? "lease until " + new Date(a().lease.expiresAt).toLocaleTimeString() : (a().lease?.error || "lease pending"))
                : (a().worker?.healthy ? "worker heartbeat " + ago(a().worker.lastKeepAliveAt) : "worker reconnecting")}
            </div>
          </div>
        </div>

        <div class="grid gap-3 lg:grid-cols-2">
          {/* Join */}
          <form class="rounded-lg border border-border/70 bg-background/35 p-3" onSubmit={doJoin}>
            <div class="mb-2 flex items-center gap-2 text-[12px] font-medium text-foreground">
              <LogIn class="size-3.5 text-emerald-400"/>Join another tab's cluster
              <HelpPopover title="Joining" label="About joining a cluster" class="ml-auto">
                <p>Open a second tab on the same origin. A fresh tab starts as its own solo control-plane. To join it to another tab's etcd cluster, create a join token there and paste it here. Control-plane joins add a voting Raft member (learner first, then promoted after catch-up). Worker joins lease a worker node record and heartbeat to the leader.</p>
              </HelpPopover>
            </div>
            <label class={labelCls} for="cluster-join-token">Join token</label>
            <input id="cluster-join-token" class={inputCls + " mb-2 font-mono text-[11.5px]"} placeholder="lkt.<id>.<secret>" autocomplete="off" spellcheck={false} value={joinToken()} onInput={(e) => setJoinToken(e.currentTarget.value)}/>
            <div class="flex items-end gap-2">
              <div class="min-w-0 flex-1">
                <label class={labelCls} for="cluster-join-role">Role</label>
                <select id="cluster-join-role" class={selectCls} value={joinRole()} onChange={(e) => setJoinRole(e.currentTarget.value)}>
                  <option value="control-plane">control-plane (etcd member)</option>
                  <option value="worker">worker (lease heartbeat)</option>
                </select>
              </div>
              <Button type="submit" size="sm" class="h-9" disabled={joining()}>{joining() ? "Joining…" : "Join cluster"}</Button>
            </div>
            <div class="mt-2 text-[10.5px] leading-relaxed text-muted-foreground">
              Tokens are single-use or bounded-use, expire, and are stored in etcd only as BLAKE3 hashes. A worker keeps a local hashed rejoin credential so it reconnects after reload.
            </div>
          </form>

          {/* Token creation */}
          <form class="rounded-lg border border-border/70 bg-background/35 p-3" onSubmit={doCreateToken}>
            <div class="mb-2 flex items-center gap-2 text-[12px] font-medium text-foreground">
              <KeyRound class="size-3.5 text-amber-300"/>Create join token
              <HelpPopover title="Join tokens" label="About join tokens" class="ml-auto">
                <p>Only the BLAKE3 hash is written to etcd. The raw token is returned once here and never appears in status, snapshots or logs. Revoking writes a delete through Raft.</p>
              </HelpPopover>
            </div>
            <div class="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <div>
                <label class={labelCls} for="cluster-token-role">Role</label>
                <select id="cluster-token-role" class={selectCls} value={tokenRole()} onChange={(e) => setTokenRole(e.currentTarget.value)}>
                  <option value="worker">worker</option>
                  <option value="control-plane">control-plane</option>
                  <option value="any">any</option>
                </select>
              </div>
              <div>
                <label class={labelCls} for="cluster-token-ttl">TTL (s)</label>
                <input id="cluster-token-ttl" type="number" min="30" max="604800" class={inputCls} value={tokenTtl()} onInput={(e) => setTokenTtl(e.currentTarget.value)}/>
              </div>
              <div>
                <label class={labelCls} for="cluster-token-uses">Uses</label>
                <input id="cluster-token-uses" type="number" min="1" max="1000" class={inputCls} value={tokenUses()} onInput={(e) => setTokenUses(e.currentTarget.value)}/>
              </div>
              <div>
                <label class={labelCls} for="cluster-token-label">Label</label>
                <input id="cluster-token-label" class={inputCls} placeholder="optional" value={tokenLabel()} onInput={(e) => setTokenLabel(e.currentTarget.value)}/>
              </div>
            </div>
            <div class="mt-2 flex items-center justify-between gap-2">
              <span class="text-[10.5px] text-muted-foreground">Scoped to one role · hash-only in etcd</span>
              <Button type="submit" size="sm" disabled={creating()}>{creating() ? "Creating…" : "Create token"}</Button>
            </div>
          </form>
        </div>

        <Show when={newToken()}>
          {(t) => (
            <div class="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3" role="status">
              <div class="mb-1 flex items-center justify-between gap-2 text-[11.5px] font-medium text-emerald-200">
                <span>New join token · {t().role} · {t().maxUses} use{t().maxUses === 1 ? "" : "s"} · expires {new Date(t().expiresAt).toLocaleTimeString()}</span>
                <Button variant="outline" size="sm" class="h-7 px-2 text-[11px]" onClick={() => { void copyText(t().token, "Join token copied to clipboard"); }}><Copy class="size-3"/> Copy</Button>
              </div>
              <code class="block break-all rounded bg-background/60 px-2 py-1.5 font-mono text-[11.5px] text-emerald-100 select-all">{t().token}</code>
              <div class="mt-1 text-[10.5px] text-emerald-200/80">This raw token is shown once and is not persisted anywhere.</div>
            </div>
          )}
        </Show>

        <Show when={(a().tokens || []).length > 0}>
          <div class="overflow-x-auto rounded-lg border border-border/70">
            <table class="w-full min-w-[560px] text-left text-[11px]">
              <thead>
                <tr class="border-b border-border/70 text-[10px] tracking-wide text-muted-foreground uppercase">
                  <th scope="col" class="px-2.5 py-1.5 font-medium">Token id</th>
                  <th scope="col" class="px-2.5 py-1.5 font-medium">Role</th>
                  <th scope="col" class="px-2.5 py-1.5 font-medium">Uses</th>
                  <th scope="col" class="px-2.5 py-1.5 font-medium">Expires</th>
                  <th scope="col" class="px-2.5 py-1.5 font-medium">Label</th>
                  <th scope="col" class="px-2.5 py-1.5 text-right font-medium">Action</th>
                </tr>
              </thead>
              <tbody>
                <For each={a().tokens}>
                  {(t) => (
                    <tr class="border-b border-border/50 last:border-0">
                      <td class="px-2.5 py-1.5 font-mono text-[10.5px] text-foreground/85">{t.id}</td>
                      <td class="px-2.5 py-1.5">{t.role}</td>
                      <td class="px-2.5 py-1.5 font-mono">{t.uses}/{t.maxUses}</td>
                      <td class="px-2.5 py-1.5 text-muted-foreground">{new Date(t.expiresAt).toLocaleString()}</td>
                      <td class="px-2.5 py-1.5 text-muted-foreground">{t.label || "—"}</td>
                      <td class="px-2.5 py-1.5 text-right">
                        <Button variant="destructive" size="sm" class="h-6 px-2 text-[10.5px]" disabled={revoking() === t.id} onClick={() => void revoke(t.id)}>
                          <Trash2 class="size-3"/> Revoke
                        </Button>
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </Show>

        <div class="text-[10.5px] leading-relaxed text-muted-foreground">
          {a().controlPlane
            ? "This tab runs a real Raft/etcd server (voting member once joined, learner while catching up). Etcd keys live under /lenslite/{config,tokens,members,nodes,workers}."
            : "This tab is a worker node: no etcd/Raft log, only a lease-backed Node record and hashed rejoin credential heartbeating to the leader."}
          <Show when={a().transport === "isolated"}>
            {" "}BroadcastChannel is unavailable here, so cross-tab discovery is disabled and this node runs solo in this tab.
          </Show>
        </div>
      </CardBox>
    );
}
