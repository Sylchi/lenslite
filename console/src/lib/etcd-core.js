/* Pure browser/Node JS etcd-style Raft server.
 *
 * This module has no DOM, IndexedDB or Node dependencies so the consensus and
 * KV semantics can be tested directly under Node. The browser cluster agent
 * injects a transport (BroadcastChannel or an in-memory test network), a
 * persistence callback, real host entropy derived random numbers and timers.
 *
 * Entropy is an explicit input: `rng()` must be provided by the caller for
 * election-timeout jitter and lease ids. There is no Math.random fallback.
 *
 * Raft implements:
 *   - persistent currentTerm / votedFor / log / snapshot metadata
 *   - leader election with majority quorum and log up-to-date checks
 *   - AppendEntries replication, commitIndex advancement and apply
 *   - InstallSnapshot + log compaction
 *   - single-server membership changes (add/remove member)
 *
 * The KV layer implements:
 *   - linearizable-ish writes by forwarding client requests to the leader
 *   - put / delete / range / txn with mod/create revisions and versions
 *   - watch on key/prefix with put/delete events
 *   - leases (grant, keepalive, revoke, leader-driven expiry)
 */
const DEFAULT_ELECTION_MIN_MS = 350;
const DEFAULT_ELECTION_MAX_MS = 700;
const DEFAULT_HEARTBEAT_MS = 90;
const DEFAULT_SNAPSHOT_THRESHOLD = 128;
const MAX_APPEND_ENTRIES = 128;
const FORWARD_TIMEOUT_MS = 5000;

export class EtcdError extends Error {
    constructor(message, code, extra) {
        super(message || code || "etcd error");
        this.name = "EtcdError";
        this.code = code || "ETCD_ERROR";
        if (extra && typeof extra === "object")
            Object.assign(this, extra);
    }
}

function clone(value) {
    return value == null ? value : JSON.parse(JSON.stringify(value));
}

function toBase64Url(bytes) {
    let bin = "";
    for (let i = 0; i < bytes.length; i++)
        bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function getRng(opts) {
    if (!opts || typeof opts.rng !== "function")
        throw new EtcdError("etcd requires an explicit rng() entropy source", "ENTROPY_REQUIRED");
    return opts.rng;
}

function validateMemberId(id) {
    return typeof id === "string" && id.length >= 4 && id.length <= 160;
}

/* ============================================================
   Raft consensus
   ============================================================ */
export class Raft {
    constructor(opts) {
        if (!opts || typeof opts.id !== "string" || !opts.id)
            throw new EtcdError("Raft requires an id", "INVALID_ID");
        if (!Array.isArray(opts.members) || !opts.members.length)
            throw new EtcdError("Raft requires a non-empty members list", "INVALID_MEMBERS");
        if (!opts.transport || typeof opts.transport.send !== "function" || typeof opts.transport.onMessage !== "function")
            throw new EtcdError("Raft requires a transport with send/onMessage", "INVALID_TRANSPORT");
        this.id = opts.id;
        this.transport = opts.transport;
        this.rng = getRng(opts);
        this.now = typeof opts.now === "function" ? opts.now : () => Date.now();
        const defaultSetTimeout = typeof setTimeout === "function" ? setTimeout : null;
        const defaultClearTimeout = typeof clearTimeout === "function" ? clearTimeout : null;
        this.setTimer = opts.setTimer || defaultSetTimeout;
        this.clearTimer = opts.clearTimer || defaultClearTimeout;
        if (typeof this.setTimer !== "function" || typeof this.clearTimer !== "function")
            throw new EtcdError("Raft requires timer functions", "INVALID_TIMER");
        if (typeof opts.onApply !== "function")
            throw new EtcdError("Raft requires onApply", "INVALID_APPLY");
        this.onApply = opts.onApply;
        this.onSnapshot = typeof opts.onSnapshot === "function" ? opts.onSnapshot : null;
        this.onSnapshotRequest = typeof opts.onSnapshotRequest === "function" ? opts.onSnapshotRequest : null;
        this.onPersist = typeof opts.onPersist === "function" ? opts.onPersist : () => { };
        this.onChange = typeof opts.onChange === "function" ? opts.onChange : () => { };
        this.onError = typeof opts.onError === "function" ? opts.onError : () => { };
        this.electionMin = Math.max(20, Number(opts.electionMin) || DEFAULT_ELECTION_MIN_MS);
        this.electionMax = Math.max(this.electionMin + 10, Number(opts.electionMax) || DEFAULT_ELECTION_MAX_MS);
        this.heartbeatMs = Math.max(10, Number(opts.heartbeatMs) || DEFAULT_HEARTBEAT_MS);
        this.snapshotThreshold = Math.max(8, Number(opts.snapshotThreshold) || DEFAULT_SNAPSHOT_THRESHOLD);

        const saved = opts.state || {};
        this.members = Array.isArray(saved.members) && saved.members.length ? Array.from(new Set(saved.members)) : Array.from(new Set(opts.members));
        /* A joining node starts as a non-voting observer: its own id is not
           part of the initial member set until the leader's __member_add
           entry is applied. Existing nodes never rely on this flag. */
        this.learner = !!opts.learner && !this.members.includes(this.id);
        if (!this.learner && !this.members.includes(this.id))
            this.members.push(this.id);
        this.currentTerm = Number(saved.currentTerm) || 0;
        this.votedFor = typeof saved.votedFor === "string" ? saved.votedFor : "";
        this.log = Array.isArray(saved.log) ? saved.log.map((e) => ({ index: Number(e.index), term: Number(e.term), cmd: clone(e.cmd) })) : [];
        this.snapshotIndex = Number(saved.snapshotIndex) || 0;
        this.snapshotTerm = Number(saved.snapshotTerm) || 0;
        this.snapshotData = saved.snapshotData === undefined ? null : clone(saved.snapshotData);
        this.snapshotMembers = Array.isArray(saved.snapshotMembers) && saved.snapshotMembers.length
            ? Array.from(new Set(saved.snapshotMembers))
            : this.members.slice();
        this.commitIndex = Number(opts.commitIndex) || this.snapshotIndex;
        this.lastApplied = Number(opts.lastApplied) || this.snapshotIndex;
        if (this.lastApplied < this.snapshotIndex)
            this.lastApplied = this.snapshotIndex;
        if (this.commitIndex < this.lastApplied)
            this.commitIndex = this.lastApplied;
        if (this.commitIndex > this.snapshotIndex && !this.log.some((e) => e.index === this.commitIndex) && this.log.length) {
            /* commitIndex restored from applied state; clamp to last log entry or snapshot */
            this.commitIndex = this.lastApplied;
        }

        this.state = "follower";
        this.leaderId = "";
        this.votes = new Set();
        this.nextIndex = new Map();
        this.matchIndex = new Map();
        this.pending = new Map();
        this.electionTimer = null;
        this.heartbeatTimer = null;
        this.stopped = true;
        this.startedAt = this.now();
        this.lastLeaderContactAt = 0;
        this.lastHeartbeatAt = 0;
        this.unregister = null;
    }

    exportState() {
        return {
            currentTerm: this.currentTerm,
            votedFor: this.votedFor,
            log: clone(this.log),
            snapshotIndex: this.snapshotIndex,
            snapshotTerm: this.snapshotTerm,
            snapshotData: clone(this.snapshotData),
            snapshotMembers: this.snapshotMembers.slice(),
            members: this.members.slice(),
        };
    }

    start() {
        if (!this.stopped)
            return;
        this.stopped = false;
        this.unregister = this.transport.onMessage((from, msg) => this.handleMessage(from, msg));
        if (this.state === "leader") {
            this.startHeartbeat();
        }
        this.resetElectionTimer();
    }

    stop() {
        this.stopped = true;
        this.clearTimers();
        if (this.unregister) {
            try { this.unregister(); } catch { /* ignore */ }
            this.unregister = null;
        }
        this.rejectPending(new EtcdError("raft stopped", "STOPPED"));
    }

    clearTimers() {
        if (this.electionTimer != null) {
            this.clearTimer(this.electionTimer);
            this.electionTimer = null;
        }
        if (this.heartbeatTimer != null) {
            this.clearTimer(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
    }

    clearElectionTimer() {
        if (this.electionTimer != null) {
            this.clearTimer(this.electionTimer);
            this.electionTimer = null;
        }
    }

    clearHeartbeatTimer() {
        if (this.heartbeatTimer != null) {
            this.clearTimer(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
    }

    quorum() {
        return Math.floor(this.members.length / 2) + 1;
    }

    lastIndex() {
        return this.log.length ? this.log[this.log.length - 1].index : this.snapshotIndex;
    }

    termAt(index) {
        if (index === 0)
            return 0;
        if (index === this.snapshotIndex)
            return this.snapshotTerm;
        if (index < this.snapshotIndex)
            return undefined;
        const e = this.entryAt(index);
        return e ? e.term : undefined;
    }

    entryAt(index) {
        if (!this.log.length || index < this.log[0].index)
            return undefined;
        const i = index - this.log[0].index;
        const e = this.log[i];
        return e && e.index === index ? e : undefined;
    }

    randomElectionDelay() {
        const r = Number(this.rng());
        if (!Number.isFinite(r))
            throw new EtcdError("rng() returned a non-finite value", "ENTROPY_INVALID");
        const clamped = Math.max(0, Math.min(0.999999, r));
        return this.electionMin + Math.floor(clamped * Math.max(1, this.electionMax - this.electionMin));
    }

    resetElectionTimer() {
        this.clearElectionTimer();
        if (this.stopped || this.state === "leader")
            return;
        let delay;
        try {
            delay = this.randomElectionDelay();
        }
        catch (e) {
            this.onError(e);
            return;
        }
        this.electionTimer = this.setTimer(() => {
            this.electionTimer = null;
            if (this.stopped || this.state === "leader")
                return;
            this.startElection();
        }, delay);
        if (this.electionTimer && typeof this.electionTimer.unref === "function")
            this.electionTimer.unref();
    }

    startHeartbeat() {
        this.clearHeartbeatTimer();
        if (this.stopped || this.state !== "leader")
            return;
        this.sendHeartbeat();
        this.heartbeatTimer = this.setTimer(() => {
            this.heartbeatTimer = null;
            if (this.stopped || this.state !== "leader")
                return;
            this.sendHeartbeat();
            this.startHeartbeat();
        }, this.heartbeatMs);
        if (this.heartbeatTimer && typeof this.heartbeatTimer.unref === "function")
            this.heartbeatTimer.unref();
    }

    persist() {
        try { this.onPersist(); } catch (e) { this.onError(e); }
    }

    notify() {
        try { this.onChange(this.status()); } catch { /* listener isolation */ }
    }

    status() {
        return {
            memberId: this.id,
            state: this.state,
            isLeader: this.state === "leader",
            leaderId: this.leaderId,
            term: this.currentTerm,
            commitIndex: this.commitIndex,
            appliedIndex: this.lastApplied,
            lastLogIndex: this.lastIndex(),
            members: this.members.slice(),
            learner: !this.members.includes(this.id),
        };
    }

    becomeFollower(term, leaderId = "") {
        const changed = this.state !== "follower" || (term != null && term !== this.currentTerm) || (leaderId && this.leaderId !== leaderId);
        if (term != null && term > this.currentTerm) {
            this.currentTerm = term;
            this.votedFor = "";
        }
        this.state = "follower";
        this.leaderId = leaderId || "";
        this.clearHeartbeatTimer();
        this.votes.clear();
        this.rejectPending(new EtcdError("leadership lost", "NOT_LEADER", { leaderId: this.leaderId }));
        this.resetElectionTimer();
        if (changed) {
            this.persist();
            this.notify();
        }
    }

    rejectPending(err) {
        for (const [idx, p] of this.pending) {
            try { p.reject(err); } catch { /* ignore */ }
        }
        this.pending.clear();
    }

    startElection() {
        if (this.stopped || this.state === "leader")
            return;
        if (!this.members.includes(this.id))
            return;
        this.state = "candidate";
        this.currentTerm += 1;
        this.votedFor = this.id;
        this.leaderId = "";
        this.votes = new Set([this.id]);
        this.clearHeartbeatTimer();
        this.resetElectionTimer();
        this.persist();
        this.notify();
        if (this.votes.size >= this.quorum()) {
            this.becomeLeader();
            return;
        }
        const lastIdx = this.lastIndex();
        const lastTerm = this.termAt(lastIdx) || 0;
        for (const m of this.members) {
            if (m === this.id)
                continue;
            this.transport.send(m, {
                type: "request-vote",
                term: this.currentTerm,
                candidateId: this.id,
                lastLogIndex: lastIdx,
                lastLogTerm: lastTerm,
            });
        }
    }

    /** Force an immediate election (used when bootstrapping a single node). */
    campaign() {
        if (!this.members.includes(this.id))
            return;
        if (!this.stopped) {
            this.clearElectionTimer();
        }
        if (this.state !== "leader")
            this.startElection();
    }

    waitForLeader(timeoutMs = 5000) {
        if (this.state === "leader")
            return Promise.resolve(this.id);
        const deadline = this.now() + timeoutMs;
        return new Promise((resolve, reject) => {
            const poll = () => {
                if (this.stopped)
                    return reject(new EtcdError("raft stopped", "STOPPED"));
                if (this.state === "leader")
                    return resolve(this.id);
                if (this.leaderId)
                    return resolve(this.leaderId);
                if (this.now() >= deadline)
                    return reject(new EtcdError("no leader elected", "NO_LEADER"));
                const t = this.setTimer(poll, 25);
                if (t && typeof t.unref === "function")
                    t.unref();
            };
            poll();
        });
    }

    becomeLeader() {
        if (this.state === "leader" || this.stopped)
            return;
        this.state = "leader";
        this.leaderId = this.id;
        this.votes.clear();
        this.clearElectionTimer();
        this.nextIndex = new Map();
        this.matchIndex = new Map();
        for (const m of this.members) {
            this.nextIndex.set(m, this.lastIndex() + 1);
            this.matchIndex.set(m, 0);
        }
        /* Append a no-op entry of the new term so entries from earlier terms
           become committed per Raft's commit rule. */
        const index = this.lastIndex() + 1;
        const entry = { index, term: this.currentTerm, cmd: { op: "noop" } };
        this.log.push(entry);
        if (!this.members.includes(this.id))
            this.members.push(this.id);
        /* The newly appended noop can be committed immediately for single-node clusters. */
        if (this.pending) {
            /* no client wait for the noop */
        }
        this.persist();
        this.notify();
        this.advanceCommit();
        this.startHeartbeat();
    }

    sendHeartbeat() {
        for (const m of this.members) {
            if (m === this.id)
                continue;
            this.sendAppend(m);
        }
    }

    sendAppend(member) {
        if (this.state !== "leader")
            return;
        let next = this.nextIndex.get(member);
        if (next == null) {
            next = this.lastIndex() + 1;
            this.nextIndex.set(member, next);
        }
        if (next <= this.snapshotIndex) {
            const data = this.snapshotData;
            const members = this.snapshotMembers.slice();
            if (data === null || data === undefined) {
                /* Cannot install snapshot without data; fall back to sending log
                   if it exists, otherwise send an empty snapshot payload. */
            }
            this.transport.send(member, {
                type: "install-snapshot",
                term: this.currentTerm,
                leaderId: this.id,
                lastIncludedIndex: this.snapshotIndex,
                lastIncludedTerm: this.snapshotTerm,
                data: data === undefined ? null : clone(data),
                members,
            });
            return;
        }
        const prevIndex = next - 1;
        const prevTerm = this.termAt(prevIndex);
        if (prevIndex > 0 && prevTerm === undefined) {
            /* next points past available entries; resend snapshot at boundary */
            this.nextIndex.set(member, this.snapshotIndex);
            this.sendAppend(member);
            return;
        }
        const entries = this.log.filter((e) => e.index >= next).slice(0, MAX_APPEND_ENTRIES).map((e) => clone(e));
        this.transport.send(member, {
            type: "append-entries",
            term: this.currentTerm,
            leaderId: this.id,
            prevLogIndex: prevIndex,
            prevLogTerm: prevTerm || 0,
            entries,
            leaderCommit: this.commitIndex,
        });
    }

    propose(cmd) {
        if (this.state !== "leader")
            return Promise.reject(new EtcdError("not leader", "NOT_LEADER", { leaderId: this.leaderId }));
        const index = this.lastIndex() + 1;
        const entry = { index, term: this.currentTerm, cmd: clone(cmd) };
        this.log.push(entry);
        this.persist();
        const promise = new Promise((resolve, reject) => {
            this.pending.set(index, { resolve, reject, term: this.currentTerm });
        });
        this.advanceCommit();
        this.sendHeartbeat();
        return promise;
    }

    sendRequestVoteReply(to, granted) {
        this.transport.send(to, {
            type: "request-vote-reply",
            term: this.currentTerm,
            voteGranted: !!granted,
            from: this.id,
        });
    }

    handleMessage(from, msg) {
        if (!msg || typeof msg !== "object" || !from)
            return;
        try {
            switch (msg.type) {
                case "request-vote":
                    this.handleRequestVote(from, msg);
                    break;
                case "request-vote-reply":
                    this.handleRequestVoteReply(from, msg);
                    break;
                case "append-entries":
                    this.handleAppendEntries(from, msg);
                    break;
                case "append-entries-reply":
                    this.handleAppendEntriesReply(from, msg);
                    break;
                case "install-snapshot":
                    this.handleInstallSnapshot(from, msg);
                    break;
                case "install-snapshot-reply":
                    this.handleInstallSnapshotReply(from, msg);
                    break;
                default:
                    break;
            }
        }
        catch (e) {
            this.onError(e);
        }
    }

    isLogUpToDate(candidateLastTerm, candidateLastIndex) {
        const myLastTerm = this.termAt(this.lastIndex()) || 0;
        const myLastIndex = this.lastIndex();
        if (candidateLastTerm !== myLastTerm)
            return candidateLastTerm > myLastTerm;
        return candidateLastIndex >= myLastIndex;
    }

    handleRequestVote(from, msg) {
        const term = Number(msg.term) || 0;
        if (term < this.currentTerm) {
            this.sendRequestVoteReply(from, false);
            return;
        }
        let changed = false;
        if (term > this.currentTerm) {
            this.currentTerm = term;
            this.votedFor = "";
            this.leaderId = "";
            if (this.state !== "follower") {
                this.state = "follower";
                this.clearHeartbeatTimer();
                this.rejectPending(new EtcdError("term changed", "NOT_LEADER"));
            }
            changed = true;
        }
        if (!this.members.includes(this.id)) {
            if (changed) {
                this.persist();
                this.notify();
            }
            this.sendRequestVoteReply(from, false);
            return;
        }
        const canVote = this.votedFor === "" || this.votedFor === msg.candidateId;
        const upToDate = this.isLogUpToDate(Number(msg.lastLogTerm) || 0, Number(msg.lastLogIndex) || 0);
        let granted = false;
        if (canVote && upToDate) {
            granted = true;
            if (this.votedFor !== msg.candidateId) {
                this.votedFor = msg.candidateId;
                changed = true;
            }
            this.resetElectionTimer();
        }
        if (changed) {
            this.persist();
            this.notify();
        }
        this.sendRequestVoteReply(from, granted);
    }

    handleRequestVoteReply(from, msg) {
        const term = Number(msg.term) || 0;
        if (term > this.currentTerm) {
            this.becomeFollower(term);
            return;
        }
        if (this.state !== "candidate" || term !== this.currentTerm)
            return;
        if (msg.voteGranted) {
            this.votes.add(from);
            if (this.votes.size >= this.quorum())
                this.becomeLeader();
        }
    }

    handleAppendEntries(from, msg) {
        const term = Number(msg.term) || 0;
        if (term < this.currentTerm) {
            this.transport.send(from, {
                type: "append-entries-reply",
                term: this.currentTerm,
                success: false,
                matchIndex: 0,
                conflictIndex: 0,
                from: this.id,
            });
            return;
        }
        let changed = false;
        if (term > this.currentTerm)
            changed = true;
        if (term > this.currentTerm || this.state !== "follower" || this.leaderId !== msg.leaderId) {
            this.currentTerm = Math.max(this.currentTerm, term);
            this.state = "follower";
            this.leaderId = String(msg.leaderId || "");
            this.votedFor = this.votedFor && term === this.currentTerm ? this.votedFor : "";
            this.clearHeartbeatTimer();
            this.rejectPending(new EtcdError("leadership changed", "NOT_LEADER", { leaderId: this.leaderId }));
            changed = true;
        }
        this.lastLeaderContactAt = this.now();
        this.resetElectionTimer();
        const prevIdx = Number(msg.prevLogIndex) || 0;
        const prevTerm = Number(msg.prevLogTerm) || 0;
        const reply = (success, extra = {}) => {
            this.transport.send(from, {
                type: "append-entries-reply",
                term: this.currentTerm,
                success,
                matchIndex: success ? (Number(msg.prevLogIndex) || 0) + (Array.isArray(msg.entries) ? msg.entries.length : 0) : 0,
                from: this.id,
                ...extra,
            });
        };
        if (prevIdx > 0 && prevIdx < this.snapshotIndex) {
            reply(false, { conflictIndex: this.snapshotIndex + 1 });
            return;
        }
        if (prevIdx > this.lastIndex()) {
            reply(false, { conflictIndex: this.lastIndex() + 1 });
            return;
        }
        if (prevIdx > 0 && this.termAt(prevIdx) !== prevTerm) {
            const conflictTerm = this.termAt(prevIdx);
            let conflictIndex = prevIdx;
            while (conflictIndex > this.snapshotIndex + 1 && this.termAt(conflictIndex - 1) === conflictTerm)
                conflictIndex--;
            reply(false, { conflictIndex, conflictTerm: conflictTerm || 0 });
            return;
        }
        const entries = Array.isArray(msg.entries) ? msg.entries : [];
        for (const raw of entries) {
            const index = Number(raw.index) || 0;
            const entryTerm = Number(raw.term) || 0;
            if (!index || index <= this.snapshotIndex)
                continue;
            const existing = this.entryAt(index);
            if (existing) {
                if (existing.term !== entryTerm) {
                    const at = index - this.log[0].index;
                    const dropped = this.log.splice(at);
                    for (const d of dropped) {
                        const p = this.pending.get(d.index);
                        if (p) {
                            this.pending.delete(d.index);
                            try { p.reject(new EtcdError("log truncated", "LOG_TRUNCATED")); } catch { /* ignore */ }
                        }
                    }
                    this.log.push({ index, term: entryTerm, cmd: clone(raw.cmd) });
                    changed = true;
                }
            }
            else {
                const nextIndex = this.lastIndex() + 1;
                if (index === nextIndex) {
                    this.log.push({ index, term: entryTerm, cmd: clone(raw.cmd) });
                    changed = true;
                }
                else if (index > nextIndex) {
                    /* gap: cannot append, ask leader to resend from nextIndex */
                    reply(false, { conflictIndex: nextIndex });
                    return;
                }
            }
        }
        const leaderCommit = Number(msg.leaderCommit) || 0;
        if (leaderCommit > this.commitIndex) {
            this.commitIndex = Math.min(leaderCommit, this.lastIndex());
            changed = true;
        }
        if (changed)
            this.persist();
        if (changed)
            this.notify();
        this.applyCommitted();
        /* applyCommitted may compact and update state; reply based on match index */
        const matchIndex = Math.min((Number(msg.prevLogIndex) || 0) + entries.length, this.lastIndex());
        this.transport.send(from, {
            type: "append-entries-reply",
            term: this.currentTerm,
            success: true,
            matchIndex,
            from: this.id,
        });
    }

    handleAppendEntriesReply(from, msg) {
        const term = Number(msg.term) || 0;
        if (term > this.currentTerm) {
            this.becomeFollower(term);
            return;
        }
        if (this.state !== "leader" || term !== this.currentTerm)
            return;
        const next = this.nextIndex.get(from);
        if (msg.success) {
            const match = Math.min(Number(msg.matchIndex) || 0, this.lastIndex());
            const prevMatch = this.matchIndex.get(from) || 0;
            if (match > prevMatch) {
                this.matchIndex.set(from, match);
            }
            this.nextIndex.set(from, Math.max(this.nextIndex.get(from) || 1, match + 1));
            this.advanceCommit();
            /* Keep catching up a follower that is still behind without waiting
               for the next heartbeat tick. */
            if ((this.nextIndex.get(from) || 1) <= this.lastIndex())
                this.sendAppend(from);
        }
        else {
            let conflict = Number(msg.conflictIndex) || 0;
            if (conflict <= 0)
                conflict = Math.max(1, (next || 1) - 1);
            const bounded = Math.max(1, Math.min(conflict, this.lastIndex() + 1));
            this.nextIndex.set(from, bounded);
            this.sendAppend(from);
        }
    }

    handleInstallSnapshot(from, msg) {
        const term = Number(msg.term) || 0;
        if (term < this.currentTerm) {
            this.transport.send(from, {
                type: "install-snapshot-reply",
                term: this.currentTerm,
                success: false,
                matchIndex: 0,
                from: this.id,
            });
            return;
        }
        let changed = false;
        if (term > this.currentTerm || this.state !== "follower" || this.leaderId !== msg.leaderId) {
            this.currentTerm = Math.max(this.currentTerm, term);
            this.state = "follower";
            this.leaderId = String(msg.leaderId || "");
            this.votedFor = "";
            this.clearHeartbeatTimer();
            this.rejectPending(new EtcdError("leadership changed", "NOT_LEADER", { leaderId: this.leaderId }));
            changed = true;
        }
        this.lastLeaderContactAt = this.now();
        this.resetElectionTimer();
        const lastIdx = Number(msg.lastIncludedIndex) || 0;
        const lastTerm = Number(msg.lastIncludedTerm) || 0;
        if (lastIdx <= this.snapshotIndex) {
            this.transport.send(from, {
                type: "install-snapshot-reply",
                term: this.currentTerm,
                success: true,
                matchIndex: this.snapshotIndex,
                from: this.id,
            });
            return;
        }
        this.snapshotIndex = lastIdx;
        this.snapshotTerm = lastTerm;
        this.snapshotData = clone(msg.data);
        this.snapshotMembers = Array.isArray(msg.members) && msg.members.length ? Array.from(new Set(msg.members)) : this.members.slice();
        /* Membership is whatever the snapshot + subsequent log entries say.
           Adding self here would let a not-yet-added learner vote early. */
        this.members = this.snapshotMembers.slice();
        if (!this.members.includes(this.id))
            this.learner = true;
        this.log = [];
        this.commitIndex = Math.max(this.commitIndex, lastIdx);
        this.lastApplied = lastIdx;
        changed = true;
        if (this.onSnapshot) {
            try { this.onSnapshot(this.snapshotData, lastIdx, lastTerm); } catch (e) { this.onError(e); }
        }
        this.persist();
        if (changed)
            this.notify();
        this.transport.send(from, {
            type: "install-snapshot-reply",
            term: this.currentTerm,
            success: true,
            matchIndex: lastIdx,
            from: this.id,
        });
    }

    handleInstallSnapshotReply(from, msg) {
        const term = Number(msg.term) || 0;
        if (term > this.currentTerm) {
            this.becomeFollower(term);
            return;
        }
        if (this.state !== "leader" || term !== this.currentTerm)
            return;
        if (msg.success) {
            const match = Number(msg.matchIndex) || 0;
            if (match > (this.matchIndex.get(from) || 0))
                this.matchIndex.set(from, match);
            this.nextIndex.set(from, Math.max(this.nextIndex.get(from) || 1, match + 1));
            this.advanceCommit();
            this.sendAppend(from);
        }
        else {
            this.nextIndex.set(from, Math.max(1, (this.nextIndex.get(from) || 1) - 1));
            this.sendAppend(from);
        }
    }

    advanceCommit() {
        if (this.state !== "leader")
            return;
        let changed = false;
        for (let n = this.lastIndex(); n > this.commitIndex; n--) {
            if (this.termAt(n) !== this.currentTerm)
                continue;
            let count = 0;
            for (const m of this.members) {
                if (m === this.id)
                    count++;
                else if ((this.matchIndex.get(m) || 0) >= n)
                    count++;
            }
            if (count >= this.quorum()) {
                this.commitIndex = n;
                changed = true;
                break;
            }
        }
        if (changed) {
            this.persist();
            this.notify();
        }
        if (this.commitIndex > this.lastApplied)
            this.applyCommitted();
    }

    applyCommitted() {
        let appliedAny = false;
        while (this.lastApplied < this.commitIndex) {
            const next = this.lastApplied + 1;
            const entry = this.entryAt(next);
            if (!entry)
                break;
            let result = null;
            if (entry.cmd && entry.cmd.op === "__member_add") {
                const memberId = String(entry.cmd.id || "");
                if (validateMemberId(memberId) && !this.members.includes(memberId)) {
                    this.members.push(memberId);
                    if (memberId === this.id)
                        this.learner = false;
                    if (this.state === "leader") {
                        this.nextIndex.set(memberId, this.lastIndex() + 1);
                        this.matchIndex.set(memberId, 0);
                    }
                }
            }
            else if (entry.cmd && entry.cmd.op === "__member_remove") {
                const memberId = String(entry.cmd.id || "");
                const idx = this.members.indexOf(memberId);
                if (idx >= 0 && this.members.length > 1) {
                    this.members.splice(idx, 1);
                    this.nextIndex.delete(memberId);
                    this.matchIndex.delete(memberId);
                    if (memberId === this.id)
                        this.learner = true;
                }
            }
            else {
                try {
                    result = this.onApply(entry);
                }
                catch (e) {
                    result = { ok: false, error: e && e.message ? e.message : String(e) };
                    this.onError(e);
                }
            }
            this.lastApplied = next;
            appliedAny = true;
            const pending = this.pending.get(next);
            if (pending) {
                this.pending.delete(next);
                try { pending.resolve(result); } catch { /* ignore */ }
            }
        }
        if (appliedAny) {
            this.persist();
            this.notify();
            this.maybeCompact();
        }
    }

    maybeCompact() {
        if (!this.onSnapshotRequest)
            return;
        const kept = this.log.length;
        if (kept <= this.snapshotThreshold || this.lastApplied <= this.snapshotIndex)
            return;
        const idx = this.lastApplied;
        const term = this.termAt(idx);
        if (term === undefined)
            return;
        let data;
        try {
            data = clone(this.onSnapshotRequest());
        }
        catch (e) {
            this.onError(e);
            return;
        }
        const snapshotMembers = this.members.slice();
        this.snapshotIndex = idx;
        this.snapshotTerm = term;
        this.snapshotData = data;
        this.snapshotMembers = snapshotMembers;
        this.log = this.log.filter((e) => e.index > idx);
        this.persist();
        this.notify();
    }

    addMember(memberId) {
        if (!validateMemberId(memberId))
            throw new EtcdError("invalid member id", "INVALID_MEMBER");
        if (this.state !== "leader")
            return Promise.reject(new EtcdError("not leader", "NOT_LEADER", { leaderId: this.leaderId }));
        if (this.members.includes(memberId))
            return Promise.resolve({ ok: true, already: true, members: this.members.slice() });
        return this.propose({ op: "__member_add", id: memberId }).then((res) => {
            if (res && res.ok === false)
                throw new EtcdError(res.error || "add member failed", res.code || "MEMBER_ADD_FAILED");
            return { ok: true, members: this.members.slice() };
        });
    }

    removeMember(memberId) {
        if (!validateMemberId(memberId))
            throw new EtcdError("invalid member id", "INVALID_MEMBER");
        if (this.state !== "leader")
            return Promise.reject(new EtcdError("not leader", "NOT_LEADER", { leaderId: this.leaderId }));
        if (!this.members.includes(memberId))
            return Promise.resolve({ ok: true, absent: true, members: this.members.slice() });
        if (this.members.length <= 1)
            throw new EtcdError("cannot remove the last member", "LAST_MEMBER");
        return this.propose({ op: "__member_remove", id: memberId }).then((res) => {
            if (res && res.ok === false)
                throw new EtcdError(res.error || "remove member failed", res.code || "MEMBER_REMOVE_FAILED");
            if (memberId === this.id)
                this.becomeFollower(this.currentTerm, "");
            return { ok: true, members: this.members.slice() };
        });
    }
}

/* ============================================================
   KV state machine
   ============================================================ */
function keyInRange(key, key0, prefix, rangeEnd) {
    if (prefix)
        return key.startsWith(key0);
    if (rangeEnd != null)
        return key >= key0 && key < rangeEnd;
    return key === key0;
}

function applyCompare(kv, cmp) {
    if (!cmp || typeof cmp !== "object")
        return false;
    const entry = kv.get(cmp.key);
    let actual;
    switch (cmp.target || "value") {
        case "value":
            actual = entry ? entry.value : "";
            break;
        case "version":
            actual = entry ? entry.version : 0;
            break;
        case "createRevision":
            actual = entry ? entry.createRevision : 0;
            break;
        case "modRevision":
            actual = entry ? entry.modRevision : 0;
            break;
        case "lease":
            actual = entry ? entry.lease : 0;
            break;
        default:
            actual = entry ? entry.value : "";
    }
    const expected = cmp.value;
    switch (cmp.result || "equal") {
        case "equal":
            return actual === expected;
        case "notEqual":
            return actual !== expected;
        case "greater":
            return actual > expected;
        case "less":
            return actual < expected;
        default:
            return false;
    }
}

class KvState {
    constructor() {
        this.revision = 0;
        this.kv = new Map();
        this.leases = new Map();
    }

    export() {
        return {
            revision: this.revision,
            kv: Array.from(this.kv.values()).map((e) => ({ ...e })),
            leases: Array.from(this.leases.values()).map((l) => ({ id: l.id, ttl: l.ttl, expiresAt: l.expiresAt, keys: Array.from(l.keys || []) })),
        };
    }

    import(data) {
        this.revision = Number(data && data.revision) || 0;
        this.kv = new Map();
        this.leases = new Map();
        if (!data)
            return;
        for (const e of Array.isArray(data.kv) ? data.kv : []) {
            if (!e || typeof e.key !== "string")
                continue;
            this.kv.set(e.key, {
                key: e.key,
                value: String(e.value == null ? "" : e.value),
                createRevision: Number(e.createRevision) || 0,
                modRevision: Number(e.modRevision) || 0,
                version: Number(e.version) || 0,
                lease: Number(e.lease) || 0,
            });
        }
        for (const l of Array.isArray(data.leases) ? data.leases : []) {
            const id = Number(l && l.id) || 0;
            if (!id)
                continue;
            this.leases.set(id, {
                id,
                ttl: Math.max(1, Number(l.ttl) || 1),
                expiresAt: Number(l.expiresAt) || 0,
                keys: new Set(Array.isArray(l.keys) ? l.keys.filter((k) => typeof k === "string") : []),
            });
        }
    }

    leaseKeys(id) {
        const lease = this.leases.get(id);
        if (!lease)
            return [];
        const keys = new Set(lease.keys);
        for (const entry of this.kv.values()) {
            if (entry.lease === id)
                keys.add(entry.key);
        }
        return Array.from(keys);
    }

    detachLeaseKey(entry) {
        if (!entry || !entry.lease)
            return;
        const lease = this.leases.get(entry.lease);
        if (lease)
            lease.keys.delete(entry.key);
    }

    apply(cmd, nowMs) {
        if (!cmd || typeof cmd !== "object")
            return { ok: true };
        const revision = this.revision;
        const events = [];
        const ts = Number(cmd.ts) || nowMs;
        switch (cmd.op) {
            case "noop":
                return { ok: true, revision };
            case "put": {
                if (typeof cmd.key !== "string" || !cmd.key)
                    return { ok: false, error: "key is required", code: "INVALID_ARGUMENT" };
                const leaseId = Number(cmd.lease) || 0;
                if (leaseId) {
                    const lease = this.leases.get(leaseId);
                    if (!lease)
                        return { ok: false, error: "lease not found", code: "LEASE_NOT_FOUND" };
                    if (lease.expiresAt <= ts)
                        return { ok: false, error: "lease expired", code: "LEASE_NOT_FOUND" };
                }
                this.revision += 1;
                const prev = this.kv.get(cmd.key);
                if (prev)
                    this.detachLeaseKey(prev);
                const next = {
                    key: cmd.key,
                    value: String(cmd.value == null ? "" : cmd.value),
                    createRevision: prev ? prev.createRevision : this.revision,
                    modRevision: this.revision,
                    version: prev ? prev.version + 1 : 1,
                    lease: leaseId,
                };
                this.kv.set(cmd.key, next);
                if (leaseId && this.leases.has(leaseId))
                    this.leases.get(leaseId).keys.add(cmd.key);
                events.push({ type: prev ? "put" : "put", key: next.key, value: next.value, prevValue: prev ? prev.value : null, revision: this.revision, createRevision: next.createRevision, modRevision: next.modRevision, version: next.version, lease: leaseId });
                return { ok: true, revision: this.revision, header: { revision: this.revision }, events, entry: { ...next } };
            }
            case "delete": {
                const key0 = String(cmd.key || "");
                const rangeEnd = cmd.rangeEnd != null ? String(cmd.rangeEnd) : null;
                const prefix = !!cmd.prefix;
                let deleted = 0;
                const victims = [];
                for (const entry of this.kv.values()) {
                    if (keyInRange(entry.key, key0, prefix, rangeEnd))
                        victims.push(entry);
                }
                if (victims.length) {
                    this.revision += 1;
                    for (const entry of victims) {
                        this.kv.delete(entry.key);
                        this.detachLeaseKey(entry);
                        deleted++;
                        events.push({ type: "delete", key: entry.key, value: null, prevValue: entry.value, revision: this.revision, createRevision: entry.createRevision, modRevision: 0, version: 0, lease: entry.lease });
                    }
                }
                return { ok: true, deleted, revision: this.revision, header: { revision: this.revision }, events };
            }
            case "txn": {
                const compares = Array.isArray(cmd.compares) ? cmd.compares : [];
                const succeeded = compares.every((c) => applyCompare(this.kv, c));
                const ops = succeeded ? (Array.isArray(cmd.success) ? cmd.success : []) : (Array.isArray(cmd.failure) ? cmd.failure : []);
                const responses = [];
                let wrote = false;
                const txnRevision = this.revision + 1;
                for (const op of ops) {
                    if (!op || typeof op !== "object")
                        continue;
                    if (op.op === "put") {
                        if (typeof op.key !== "string" || !op.key) {
                            responses.push({ ok: false, error: "key is required" });
                            continue;
                        }
                        const leaseId = Number(op.lease) || 0;
                        if (leaseId) {
                            const lease = this.leases.get(leaseId);
                            if (!lease || lease.expiresAt <= ts) {
                                responses.push({ ok: false, error: "lease not found" });
                                continue;
                            }
                        }
                        if (!wrote) {
                            this.revision = txnRevision;
                            wrote = true;
                        }
                        const prev = this.kv.get(op.key);
                        if (prev)
                            this.detachLeaseKey(prev);
                        const next = {
                            key: op.key,
                            value: String(op.value == null ? "" : op.value),
                            createRevision: prev ? prev.createRevision : this.revision,
                            modRevision: this.revision,
                            version: prev ? prev.version + 1 : 1,
                            lease: leaseId,
                        };
                        this.kv.set(op.key, next);
                        if (leaseId && this.leases.has(leaseId))
                            this.leases.get(leaseId).keys.add(op.key);
                        events.push({ type: "put", key: next.key, value: next.value, prevValue: prev ? prev.value : null, revision: this.revision, createRevision: next.createRevision, modRevision: next.modRevision, version: next.version, lease: leaseId });
                        responses.push({ ok: true, key: next.key, revision: this.revision });
                    }
                    else if (op.op === "delete") {
                        const key0 = String(op.key || "");
                        const prefix = !!op.prefix;
                        const rangeEnd = op.rangeEnd != null ? String(op.rangeEnd) : null;
                        const victims = [];
                        for (const entry of this.kv.values())
                            if (keyInRange(entry.key, key0, prefix, rangeEnd))
                                victims.push(entry);
                        if (victims.length && !wrote) {
                            this.revision = txnRevision;
                            wrote = true;
                        }
                        for (const entry of victims) {
                            this.kv.delete(entry.key);
                            this.detachLeaseKey(entry);
                            events.push({ type: "delete", key: entry.key, value: null, prevValue: entry.value, revision: this.revision, createRevision: entry.createRevision, modRevision: 0, version: 0, lease: entry.lease });
                        }
                        responses.push({ ok: true, deleted: victims.length, revision: this.revision });
                    }
                    else if (op.op === "range") {
                        responses.push({ ok: true, kvs: this.rangeLocal(op).kvs, revision: this.revision });
                    }
                }
                return { ok: true, succeeded, revision: this.revision, header: { revision: this.revision }, responses, events };
            }
            case "lease-grant": {
                const id = Number(cmd.leaseId) || 0;
                const ttl = Math.max(1, Math.min(86400, Number(cmd.ttl) || 10));
                if (!id)
                    return { ok: false, error: "lease id is required", code: "INVALID_ARGUMENT" };
                if (this.leases.has(id))
                    return { ok: false, error: "lease already exists", code: "LEASE_EXISTS" };
                const expiresAt = ts + ttl * 1000;
                this.leases.set(id, { id, ttl, expiresAt, keys: new Set() });
                return { ok: true, id, ttl, expiresAt, revision: this.revision, header: { revision: this.revision } };
            }
            case "lease-keepalive": {
                const id = Number(cmd.leaseId) || 0;
                const lease = this.leases.get(id);
                if (!lease)
                    return { ok: false, error: "lease not found", code: "LEASE_NOT_FOUND" };
                if (lease.expiresAt <= ts)
                    return { ok: false, error: "lease expired", code: "LEASE_NOT_FOUND" };
                if (cmd.ttl != null)
                    lease.ttl = Math.max(1, Math.min(86400, Number(cmd.ttl) || lease.ttl));
                lease.expiresAt = ts + lease.ttl * 1000;
                return { ok: true, id: lease.id, ttl: lease.ttl, expiresAt: lease.expiresAt, revision: this.revision, header: { revision: this.revision } };
            }
            case "lease-revoke": {
                const id = Number(cmd.leaseId) || 0;
                const lease = this.leases.get(id);
                if (!lease)
                    return { ok: false, error: "lease not found", code: "LEASE_NOT_FOUND" };
                const keys = this.leaseKeys(id);
                let deleted = 0;
                if (keys.length) {
                    this.revision += 1;
                    for (const key of keys) {
                        const entry = this.kv.get(key);
                        if (!entry)
                            continue;
                        this.kv.delete(key);
                        deleted++;
                        events.push({ type: "delete", key, value: null, prevValue: entry.value, revision: this.revision, createRevision: entry.createRevision, modRevision: 0, version: 0, lease: id });
                    }
                }
                this.leases.delete(id);
                return { ok: true, deleted, revision: this.revision, header: { revision: this.revision }, events };
            }
            default:
                return { ok: false, error: "unsupported command", code: "INVALID_ARGUMENT" };
        }
    }

    rangeLocal(opts = {}) {
        const key0 = String(opts.key || "");
        const prefix = !!opts.prefix;
        const rangeEnd = opts.rangeEnd != null ? String(opts.rangeEnd) : null;
        const limit = Number(opts.limit) > 0 ? Number(opts.limit) : 0;
        const out = [];
        for (const entry of this.kv.values()) {
            if (key0 && keyInRange(entry.key, key0, prefix, rangeEnd))
                out.push({ ...entry });
        }
        if (!key0) {
            /* empty key with rangeEnd covers all keys below rangeEnd */
            if (rangeEnd != null) {
                out.length = 0;
                for (const entry of this.kv.values()) {
                    if (entry.key < rangeEnd)
                        out.push({ ...entry });
                }
            }
            else if (prefix) {
                out.length = 0;
                for (const entry of this.kv.values())
                    out.push({ ...entry });
            }
        }
        out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        return { revision: this.revision, kvs: limit ? out.slice(0, limit) : out };
    }

    compact() {
        /* no historical revisions retained: current state only */
        return this.export();
    }
}

/* ============================================================
   EtcdServer: Raft + KV + leases + watches + forwarding
   ============================================================ */
export class EtcdServer {
    constructor(opts) {
        if (!opts || typeof opts.id !== "string" || !opts.id)
            throw new EtcdError("EtcdServer requires an id", "INVALID_ID");
        if (!Array.isArray(opts.members) || !opts.members.length)
            throw new EtcdError("EtcdServer requires members", "INVALID_MEMBERS");
        if (!opts.transport)
            throw new EtcdError("EtcdServer requires a transport", "INVALID_TRANSPORT");
        this.id = opts.id;
        this.opts = opts;
        this.transport = opts.transport;
        this.rng = getRng(opts);
        this.now = typeof opts.now === "function" ? opts.now : () => Date.now();
        this.setTimer = opts.setTimer || (typeof setTimeout === "function" ? setTimeout : null);
        this.clearTimer = opts.clearTimer || (typeof clearTimeout === "function" ? clearTimeout : null);
        this.persistence = opts.persistence || null;
        this.state = new KvState();
        this.watchers = new Set();
        this.nextWatcherId = 1;
        this.expiryTimer = null;
        this.expiring = new Set();
        this.stopped = true;
        this.onStatus = typeof opts.onStatus === "function" ? opts.onStatus : () => { };
        this.onEvent = typeof opts.onEvent === "function" ? opts.onEvent : () => { };
        this.onError = typeof opts.onError === "function" ? opts.onError : () => { };
        this.persistScheduled = false;
        this.persistRunning = false;
        this.persistDirty = false;
        this.persistWaiters = [];
        this.lastPersistError = "";
        this.initial = null;
        this.raft = null;
        this.unregisterRpc = null;
        this.onRaftState = null;
    }

    async load() {
        if (!this.persistence || typeof this.persistence.load !== "function")
            return null;
        try {
            return await this.persistence.load();
        }
        catch (e) {
            this.onError(e);
            return null;
        }
    }

    restoreSaved(saved) {
        if (!saved || typeof saved !== "object")
            return false;
        const raftData = saved.raft && typeof saved.raft === "object" ? saved.raft : null;
        const applied = saved.applied && typeof saved.applied === "object" ? saved.applied : null;
        if (!raftData)
            return false;
        this._restoredRaftState = raftData;
        if (applied && applied.data)
            this.state.import(applied.data);
        this._restoredAppliedIndex = Number(applied && applied.index) || Number(raftData.snapshotIndex) || 0;
        return true;
    }

    async start() {
        if (!this.stopped)
            return;
        let saved = null;
        if (this.opts.loadState) {
            try { saved = await this.opts.loadState(); } catch (e) { this.onError(e); }
        }
        else {
            saved = await this.load();
        }
        this.restoreSaved(saved);
        const raftState = this._restoredRaftState || (this.opts.state && this.opts.state.raft) || null;
        const appliedIndex = this._restoredAppliedIndex != null ? this._restoredAppliedIndex : Number(this.opts.state && this.opts.state.appliedIndex) || (raftState ? Number(raftState.snapshotIndex) || 0 : 0);
        if (this.opts.initialState && !raftState) {
            this.state.import(this.opts.initialState);
        }
        const raftOpts = {
            id: this.id,
            members: this.opts.members,
            transport: this.transport,
            rng: this.rng,
            now: this.now,
            setTimer: this.setTimer,
            clearTimer: this.clearTimer,
            electionMin: this.opts.electionMin,
            electionMax: this.opts.electionMax,
            heartbeatMs: this.opts.heartbeatMs,
            snapshotThreshold: this.opts.snapshotThreshold,
            learner: !!this.opts.learner,
            state: raftState || undefined,
            commitIndex: appliedIndex,
            lastApplied: appliedIndex,
            onApply: (entry) => this.applyEntry(entry),
            onSnapshot: (data) => this.restoreSnapshot(data),
            onSnapshotRequest: () => this.state.export(),
            onPersist: () => this.schedulePersist(),
            onChange: (st) => {
                this.onStatus({ ...st, revision: this.state.revision });
                if (st.isLeader)
                    this.ensureExpiryTimer();
                else
                    this.stopExpiryTimer();
            },
            onError: (e) => this.onError(e),
        };
        this.raft = new Raft(raftOpts);
        this.stopped = false;
        this.raft.start();
        if (this.transport && typeof this.transport.onRequest === "function") {
            this.unregisterRpc = this.transport.onRequest("etcd", async (payload, from) => {
                if (!payload || typeof payload !== "object")
                    return { ok: false, error: "invalid etcd request" };
                return await this.handleRpc(String(payload.op || ""), payload.params || {}, from);
            });
        }
        this.onStatus({ ...this.raft.status(), revision: this.state.revision });
        return this;
    }

    restoreSnapshot(data) {
        this.state.import(data);
        this.emitEvents([]);
    }

    stop() {
        this.stopped = true;
        this.stopExpiryTimer();
        if (this.unregisterRpc) {
            try { this.unregisterRpc(); } catch { /* ignore */ }
            this.unregisterRpc = null;
        }
        if (this.raft) {
            try { this.raft.stop(); } catch { /* ignore */ }
        }
    }

    applyEntry(entry) {
        const cmd = entry && entry.cmd;
        let result;
        try {
            result = this.state.apply(cmd, this.now());
        }
        catch (e) {
            result = { ok: false, error: e && e.message ? e.message : String(e) };
        }
        if (result && Array.isArray(result.events) && result.events.length)
            this.emitEvents(result.events);
        return result;
    }

    serialize() {
        const raftState = this.raft ? this.raft.exportState() : this._restoredRaftState || null;
        return {
            v: 1,
            savedAt: this.now(),
            raft: raftState,
            applied: {
                index: this.raft ? this.raft.lastApplied : (this._restoredAppliedIndex || 0),
                data: this.state.export(),
            },
        };
    }

    schedulePersist() {
        /* Persist is coalesced but not dropped: every call eventually writes the
           latest snapshot through the caller's async persistence adapter. */
        if (!this.persistence || typeof this.persistence.save !== "function")
            return;
        this.persistDirty = true;
        if (this.persistRunning)
            return;
        this.persistRunning = true;
        const runner = async () => {
            while (this.persistDirty) {
                this.persistDirty = false;
                const snapshot = this.serialize();
                try {
                    await this.persistence.save(snapshot);
                    this.lastPersistError = "";
                }
                catch (e) {
                    this.lastPersistError = e && e.message ? e.message : String(e);
                    this.onError(e);
                }
            }
            this.persistRunning = false;
            const waiters = this.persistWaiters.splice(0);
            waiters.forEach((fn) => fn());
        };
        void runner();
    }

    async flushPersist() {
        if (!this.persistRunning && !this.persistDirty)
            return;
        await new Promise((resolve) => this.persistWaiters.push(resolve));
    }

    status() {
        return {
            ...(this.raft ? this.raft.status() : { memberId: this.id, state: "stopped", isLeader: false, leaderId: "", term: 0, commitIndex: 0, appliedIndex: 0, members: [], learner: !!this.opts.learner }),
            revision: this.state.revision,
            lastPersistError: this.lastPersistError,
        };
    }

    isLeader() {
        return !!(this.raft && this.raft.state === "leader");
    }

    leaderId() {
        return this.raft ? this.raft.leaderId : "";
    }

    async campaign() {
        if (this.raft)
            this.raft.campaign();
    }

    async waitForLeader(timeoutMs = 5000) {
        if (!this.raft)
            throw new EtcdError("server not started", "NOT_STARTED");
        return await this.raft.waitForLeader(timeoutMs);
    }

    /* ---------- KV client API ---------- */
    async _forward(op, params) {
        const leader = this.leaderId();
        if (!leader || leader === this.id) {
            const err = new EtcdError("no leader available", "NO_LEADER");
            err.leaderId = leader || "";
            throw err;
        }
        if (!this.transport || typeof this.transport.request !== "function") {
            const err = new EtcdError("not leader", "NOT_LEADER", { leaderId: leader });
            throw err;
        }
        const reply = await this.transport.request(leader, "etcd", { op, params }, FORWARD_TIMEOUT_MS);
        if (!reply)
            throw new EtcdError("leader did not respond", "NO_LEADER", { leaderId: leader });
        if (reply.ok === false) {
            const err = new EtcdError(reply.error || "etcd request failed", reply.code || "ETCD_ERROR");
            if (reply.leaderId)
                err.leaderId = reply.leaderId;
            throw err;
        }
        return reply.result;
    }

    async _localOrForward(op, params, localFn) {
        if (this.isLeader())
            return await localFn();
        const leader = this.leaderId();
        if (leader)
            return await this._forward(op, params);
        throw new EtcdError("no leader available", "NO_LEADER");
    }

    async handleRpc(op, params, from) {
        if (!this.isLeader()) {
            return { ok: false, error: "not leader", code: "NOT_LEADER", leaderId: this.leaderId() };
        }
        try {
            const result = await this._dispatchLocal(op, params || {});
            return { ok: true, result };
        }
        catch (e) {
            return {
                ok: false,
                error: e && e.message ? e.message : String(e),
                code: (e && e.code) || "ETCD_ERROR",
                leaderId: this.leaderId(),
            };
        }
    }

    async _dispatchLocal(op, params) {
        switch (op) {
            case "put":
                return await this._localPut(params);
            case "delete":
                return await this._localDelete(params);
            case "txn":
                return await this._localTxn(params);
            case "range":
                return this.state.rangeLocal(params);
            case "lease-grant":
                return await this._localLeaseGrant(params);
            case "lease-keepalive":
                return await this._localLeaseKeepAlive(params);
            case "lease-revoke":
                return await this._localLeaseRevoke(params);
            case "member-add":
                return await this._localMemberAdd(params);
            case "member-remove":
                return await this._localMemberRemove(params);
            case "status":
                return this.status();
            default:
                throw new EtcdError("unsupported etcd op: " + op, "INVALID_ARGUMENT");
        }
    }

    async _proposeChecked(cmd) {
        const res = await this.raft.propose(cmd);
        if (res && res.ok === false) {
            const err = new EtcdError(res.error || "command failed", res.code || "ETCD_ERROR");
            throw err;
        }
        return res;
    }

    async _localPut(params) {
        const cmd = {
            op: "put",
            key: String(params.key == null ? "" : params.key),
            value: String(params.value == null ? "" : params.value),
            ts: this.now(),
        };
        if (params.lease)
            cmd.lease = Number(params.lease) || 0;
        const res = await this._proposeChecked(cmd);
        return { revision: res.revision, header: res.header, ...(res.entry ? { key: res.entry.key, modRevision: res.entry.modRevision, version: res.entry.version } : {}) };
    }

    async _localDelete(params) {
        const cmd = {
            op: "delete",
            key: String(params.key == null ? "" : params.key),
            ts: this.now(),
        };
        if (params.prefix)
            cmd.prefix = true;
        if (params.rangeEnd != null)
            cmd.rangeEnd = String(params.rangeEnd);
        const res = await this._proposeChecked(cmd);
        return { deleted: res.deleted, revision: res.revision, header: res.header };
    }

    async _localTxn(params) {
        const cmd = { op: "txn", compares: clone(params.compares || []), success: clone(params.success || []), failure: clone(params.failure || []), ts: this.now() };
        const res = await this._proposeChecked(cmd);
        return { succeeded: res.succeeded, responses: res.responses, revision: res.revision, header: res.header };
    }

    async _localLeaseGrant(params) {
        let id = Number(params.id) || 0;
        let attempts = 0;
        while (!id && attempts < 8) {
            attempts++;
            id = this.randomLeaseId();
            if (this.state.leases.has(id))
                id = 0;
        }
        if (!id)
            throw new EtcdError("could not allocate lease id", "ENTROPY_ERROR");
        const cmd = { op: "lease-grant", leaseId: id, ttl: params.ttl, ts: this.now() };
        const res = await this._proposeChecked(cmd);
        return { id: res.id, ttl: res.ttl, expiresAt: res.expiresAt, header: res.header, revision: res.revision };
    }

    async _localLeaseKeepAlive(params) {
        const cmd = { op: "lease-keepalive", leaseId: Number(params.id) || 0, ts: this.now() };
        if (params.ttl != null)
            cmd.ttl = params.ttl;
        const res = await this._proposeChecked(cmd);
        return { id: res.id, ttl: res.ttl, expiresAt: res.expiresAt, header: res.header };
    }

    async _localLeaseRevoke(params) {
        const cmd = { op: "lease-revoke", leaseId: Number(params.id) || 0, ts: this.now() };
        const res = await this._proposeChecked(cmd);
        return { id: Number(params.id) || 0, deleted: res.deleted, revision: res.revision, header: res.header };
    }

    async _localMemberAdd(params) {
        const res = await this.raft.addMember(String(params.memberId || ""));
        return { ok: true, members: res.members || (this.raft ? this.raft.members.slice() : []) };
    }

    async _localMemberRemove(params) {
        const res = await this.raft.removeMember(String(params.memberId || ""));
        return { ok: true, members: res.members || (this.raft ? this.raft.members.slice() : []) };
    }

    randomLeaseId() {
        /* Positive 53-bit integer from the explicit host-entropy rng. */
        const bytes = new Uint8Array(7);
        for (let i = 0; i < bytes.length; i++) {
            const r = Number(this.rng());
            if (!Number.isFinite(r))
                throw new EtcdError("rng() returned a non-finite value", "ENTROPY_INVALID");
            bytes[i] = Math.floor(Math.max(0, Math.min(0.999999, r)) * 256);
        }
        let n = 0;
        for (let i = 0; i < bytes.length; i++)
            n = n * 256 + bytes[i];
        n = n % 9007199254740991;
        return n > 0 ? n : 1;
    }

    /* Public API: forwards to leader when called on a follower. */
    async put(key, value, opts = {}) {
        const params = { key, value, lease: opts.lease };
        return await this._localOrForward("put", params, () => this._localPut(params));
    }

    async delete(key, opts = {}) {
        const params = { key, prefix: opts.prefix, rangeEnd: opts.rangeEnd };
        return await this._localOrForward("delete", params, () => this._localDelete(params));
    }

    async txn(params) {
        const p = { compares: params.compares || [], success: params.success || [], failure: params.failure || [] };
        return await this._localOrForward("txn", p, () => this._localTxn(p));
    }

    async range(opts = {}) {
        if (this.isLeader())
            return this.state.rangeLocal(opts);
        const leader = this.leaderId();
        if (leader) {
            try {
                return await this._forward("range", opts);
            }
            catch {
                /* fall back to local applied state if the live leader is unreachable */
            }
        }
        return this.state.rangeLocal(opts);
    }

    rangeLocal(opts = {}) {
        return this.state.rangeLocal(opts);
    }

    async leaseGrant(ttl, opts = {}) {
        const params = { ttl: Math.max(1, Math.min(86400, Math.round(Number(ttl) || 10))), id: opts.id };
        return await this._localOrForward("lease-grant", params, () => this._localLeaseGrant(params));
    }

    async leaseKeepAlive(id, ttl) {
        const params = { id, ttl };
        return await this._localOrForward("lease-keepalive", params, () => this._localLeaseKeepAlive(params));
    }

    async leaseRevoke(id) {
        const params = { id };
        return await this._localOrForward("lease-revoke", params, () => this._localLeaseRevoke(params));
    }

    async addMember(memberId) {
        const params = { memberId };
        return await this._localOrForward("member-add", params, () => this._localMemberAdd(params));
    }

    async removeMember(memberId) {
        const params = { memberId };
        return await this._localOrForward("member-remove", params, () => this._localMemberRemove(params));
    }

    /* ---------- watches ---------- */
    watch(opts, handler) {
        if (!opts || typeof opts.key !== "string" || typeof handler !== "function")
            throw new EtcdError("watch requires key and handler", "INVALID_ARGUMENT");
        const id = this.nextWatcherId++;
        const watcher = {
            id,
            key: opts.key,
            prefix: !!opts.prefix,
            rangeEnd: opts.rangeEnd != null ? String(opts.rangeEnd) : null,
            handler,
            active: true,
        };
        this.watchers.add(watcher);
        return () => {
            watcher.active = false;
            this.watchers.delete(watcher);
        };
    }

    emitEvents(events) {
        if (!events || !events.length)
            return;
        for (const ev of events) {
            for (const w of Array.from(this.watchers)) {
                if (!w.active)
                    continue;
                if (!keyInRange(ev.key, w.key, w.prefix, w.rangeEnd))
                    continue;
                try {
                    const p = w.handler({ ...ev });
                    if (p && typeof p.catch === "function")
                        p.catch(() => { /* watcher isolation */ });
                }
                catch {
                    /* watcher isolation */
                }
            }
            try { this.onEvent(ev); } catch { /* listener isolation */ }
        }
    }

    /* ---------- lease expiry (leader only) ---------- */
    ensureExpiryTimer() {
        if (this.expiryTimer != null || this.stopped)
            return;
        const tick = async () => {
            this.expiryTimer = null;
            if (this.stopped || !this.isLeader())
                return;
            try {
                const ts = this.now();
                for (const lease of Array.from(this.state.leases.values())) {
                    if (lease.expiresAt <= ts && !this.expiring.has(lease.id)) {
                        this.expiring.add(lease.id);
                        this._localLeaseRevoke({ id: lease.id }).catch((e) => {
                            if (e && e.code === "LEASE_NOT_FOUND") return;
                            this.onError(e);
                        }).finally(() => this.expiring.delete(lease.id));
                    }
                }
            }
            catch (e) {
                this.onError(e);
            }
            if (!this.stopped && this.isLeader()) {
                this.expiryTimer = this.setTimer(tick, 700);
                if (this.expiryTimer && typeof this.expiryTimer.unref === "function")
                    this.expiryTimer.unref();
            }
        };
        this.expiryTimer = this.setTimer(tick, 700);
        if (this.expiryTimer && typeof this.expiryTimer.unref === "function")
            this.expiryTimer.unref();
    }

    stopExpiryTimer() {
        if (this.expiryTimer != null) {
            try { this.clearTimer(this.expiryTimer); } catch { /* ignore */ }
            this.expiryTimer = null;
        }
    }
}

/* Utilities shared by the browser cluster agent and tests. */
export function randomToken(bytes = 24, rng) {
    if (typeof rng !== "function")
        throw new EtcdError("randomToken requires an explicit rng", "ENTROPY_REQUIRED");
    const out = new Uint8Array(bytes);
    for (let i = 0; i < bytes.length; i++) {
        const r = Number(rng());
        if (!Number.isFinite(r))
            throw new EtcdError("rng() returned a non-finite value", "ENTROPY_INVALID");
        const q = Math.floor(Math.max(0, Math.min(0.999999, r)) * 256);
        out[i] = q & 0xff;
    }
    return toBase64Url(out);
}

export function parseEtcdJson(res) {
    if (!res || !res.kvs || !res.kvs.length)
        return null;
    try {
        return JSON.parse(res.kvs[0].value);
    }
    catch {
        return null;
    }
}

export const ETCD_LIMITS = {
    ELECTION_MIN_MS: DEFAULT_ELECTION_MIN_MS,
    ELECTION_MAX_MS: DEFAULT_ELECTION_MAX_MS,
    HEARTBEAT_MS: DEFAULT_HEARTBEAT_MS,
    SNAPSHOT_THRESHOLD: DEFAULT_SNAPSHOT_THRESHOLD,
};
