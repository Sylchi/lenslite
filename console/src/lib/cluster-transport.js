/* Cross-tab transport for the browser-native cluster.
 *
 * Each browser tab is a node with its own endpoint. The transport is a small
 * message bus with three primitives used by Raft, etcd RPC forwarding and
 * cluster control:
 *
 *   - send(to, msg)        fire-and-forget Raft messages
 *   - request(to, channel) request/response RPC with a timeout
 *   - broadcast(topic)     discovery / presence announcements
 *
 * Two implementations are provided: an in-memory network for deterministic
 * Node tests, and a BroadcastChannel network so isolated browser tabs on the
 * same origin can form a cluster.
 *
 * Messages are JSON-shaped and always carry the sender id. Transport code
 * never invents secrets or entropy; ids are per-endpoint sequence numbers.
 */

function cloneValue(value) {
    if (value === undefined)
        return undefined;
    return JSON.parse(JSON.stringify(value));
}

function makeError(message, code, extra) {
    const err = new Error(message || code || "cluster transport error");
    err.code = code || "TRANSPORT_ERROR";
    if (extra && typeof extra === "object")
        Object.assign(err, extra);
    return err;
}

export class ClusterEndpoint {
    constructor(network, nodeId) {
        if (!network || typeof network._post !== "function")
            throw makeError("cluster endpoint requires a network", "INVALID_NETWORK");
        if (typeof nodeId !== "string" || !nodeId)
            throw makeError("cluster endpoint requires a nodeId", "INVALID_NODE_ID");
        this.network = network;
        this.nodeId = nodeId;
        this.closed = false;
        this.seq = 0;
        this.messageHandlers = new Set();
        this.broadcastHandlers = new Map();
        this.requestHandlers = new Map();
        this.pending = new Map();
        this.stats = { sent: 0, received: 0, errors: 0 };
        this.setTimer = network.setTimer || ((fn, ms) => setTimeout(fn, ms));
        this.clearTimer = network.clearTimer || ((id) => clearTimeout(id));
    }

    _assertOpen() {
        if (this.closed)
            throw makeError("cluster endpoint is closed", "ENDPOINT_CLOSED");
    }

    send(to, msg) {
        if (this.closed)
            return false;
        if (typeof to !== "string" || !to)
            return false;
        this.stats.sent += 1;
        this.network._post({
            t: "msg",
            from: this.nodeId,
            to,
            channel: "raft",
            payload: cloneValue(msg),
        }, this);
        return true;
    }

    onMessage(handler) {
        if (typeof handler !== "function")
            throw makeError("onMessage requires a handler", "INVALID_HANDLER");
        this.messageHandlers.add(handler);
        return () => { this.messageHandlers.delete(handler); };
    }

    broadcast(topic, payload) {
        if (this.closed)
            return false;
        if (typeof topic !== "string" || !topic)
            return false;
        this.stats.sent += 1;
        this.network._post({
            t: "bcast",
            from: this.nodeId,
            topic,
            payload: cloneValue(payload),
        }, this);
        return true;
    }

    onBroadcast(topicOrHandler, maybeHandler) {
        let topic = null;
        let handler = topicOrHandler;
        if (typeof topicOrHandler === "string") {
            topic = topicOrHandler;
            handler = maybeHandler;
        }
        if (typeof handler !== "function")
            throw makeError("onBroadcast requires a handler", "INVALID_HANDLER");
        const entry = { topic, handler };
        const list = this.broadcastHandlers.get("*") || [];
        list.push(entry);
        this.broadcastHandlers.set("*", list);
        return () => {
            const cur = this.broadcastHandlers.get("*") || [];
            const idx = cur.indexOf(entry);
            if (idx >= 0)
                cur.splice(idx, 1);
        };
    }

    request(to, channel, payload, timeoutMs = 5000) {
        if (this.closed)
            return Promise.reject(makeError("cluster endpoint is closed", "ENDPOINT_CLOSED"));
        if (typeof to !== "string" || !to)
            return Promise.reject(makeError("request requires a target node", "INVALID_TARGET"));
        if (typeof channel !== "string" || !channel)
            return Promise.reject(makeError("request requires a channel", "INVALID_CHANNEL"));
        this.seq += 1;
        const id = this.nodeId + ":" + this.seq;
        return this._requestWithId(to, channel, payload, timeoutMs, id);
    }

    _requestWithId(to, channel, payload, timeoutMs, id) {
        return new Promise((resolve, reject) => {
            const timeout = Math.max(1, Number(timeoutMs) || 5000);
            const timer = this.setTimer(() => {
                if (!this.pending.has(id))
                    return;
                this.pending.delete(id);
                this.stats.errors += 1;
                reject(makeError("cluster request to " + to + " timed out", "REQUEST_TIMEOUT", { channel }));
            }, timeout);
            this.pending.set(id, { resolve, reject, timer, to, channel });
            this.stats.sent += 1;
            try {
                this.network._post({
                    t: "req",
                    id,
                    from: this.nodeId,
                    to,
                    channel,
                    payload: cloneValue(payload),
                }, this);
            }
            catch (err) {
                this.pending.delete(id);
                this.clearTimer(timer);
                reject(err);
            }
        });
    }

    onRequest(channel, handler) {
        if (typeof channel !== "string" || !channel)
            throw makeError("onRequest requires a channel", "INVALID_CHANNEL");
        if (typeof handler !== "function")
            throw makeError("onRequest requires a handler", "INVALID_HANDLER");
        this.requestHandlers.set(channel, handler);
        return () => {
            if (this.requestHandlers.get(channel) === handler)
                this.requestHandlers.delete(channel);
        };
    }

    _receive(msg) {
        if (this.closed || !msg || typeof msg !== "object")
            return;
        this.stats.received += 1;
        try {
            if (msg.t === "msg") {
                if (msg.to !== this.nodeId || msg.from === this.nodeId)
                    return;
                for (const fn of Array.from(this.messageHandlers)) {
                    try { fn(msg.from, msg.payload); }
                    catch { this.stats.errors += 1; }
                }
                return;
            }
            if (msg.t === "bcast") {
                for (const entry of (this.broadcastHandlers.get("*") || []).slice()) {
                    if (entry.topic && entry.topic !== msg.topic)
                        continue;
                    try { entry.handler(msg.from, msg.payload, msg.topic); }
                    catch { this.stats.errors += 1; }
                }
                return;
            }
            if (msg.t === "req") {
                if (msg.to !== this.nodeId)
                    return;
                this._handleRequest(msg);
                return;
            }
            if (msg.t === "res") {
                if (msg.to !== this.nodeId)
                    return;
                const p = this.pending.get(msg.id);
                if (!p)
                    return;
                this.pending.delete(msg.id);
                this.clearTimer(p.timer);
                if (msg.ok) {
                    p.resolve(msg.result);
                }
                else {
                    const e = msg.error || {};
                    const extra = { remote: true };
                    if (e.leaderId)
                        extra.leaderId = e.leaderId;
                    p.reject(makeError(e.message || "cluster request failed", e.code || "RPC_ERROR", extra));
                }
                return;
            }
        }
        catch {
            this.stats.errors += 1;
        }
    }

    async _handleRequest(msg) {
        const handler = this.requestHandlers.get(msg.channel);
        if (!handler) {
            this._postReply(msg, { ok: false, error: { message: "no handler for channel " + msg.channel, code: "NO_HANDLER" } });
            return;
        }
        let reply;
        try {
            const result = await handler(msg.payload, msg.from);
            reply = { ok: true, result };
        }
        catch (err) {
            reply = {
                ok: false,
                error: {
                    message: err && err.message ? err.message : String(err),
                    code: (err && err.code) || "HANDLER_ERROR",
                    leaderId: err && err.leaderId ? err.leaderId : undefined,
                },
            };
            this.stats.errors += 1;
        }
        this._postReply(msg, reply);
    }

    _postReply(msg, reply) {
        if (this.closed)
            return;
        this.stats.sent += 1;
        try {
            this.network._post({
                t: "res",
                id: msg.id,
                from: this.nodeId,
                to: msg.from,
                channel: msg.channel,
                ok: !!reply.ok,
                result: reply.ok ? cloneValue(reply.result) : undefined,
                error: reply.ok ? undefined : reply.error,
            }, this);
        }
        catch { /* requester is gone */ }
    }

    close() {
        if (this.closed)
            return;
        this.closed = true;
        for (const p of this.pending.values()) {
            this.clearTimer(p.timer);
            try { p.reject(makeError("cluster endpoint closed", "ENDPOINT_CLOSED")); } catch { /* ignore */ }
        }
        this.pending.clear();
        try { this.network._leave(this); } catch { /* ignore */ }
    }
}

export class MemoryNetwork {
    constructor(opts = {}) {
        this.kind = "memory";
        this.endpoints = new Set();
        this.offline = new Set();
        this.messageCount = 0;
        this.setTimer = opts.setTimer || null;
        this.clearTimer = opts.clearTimer || null;
        this.dropNext = 0;
    }

    join(nodeId) {
        const endpoint = new ClusterEndpoint(this, nodeId);
        this.endpoints.add(endpoint);
        return endpoint;
    }

    close() {
        for (const ep of Array.from(this.endpoints))
            ep.close();
        this.endpoints.clear();
    }

    setOffline(nodeId, offline = true) {
        if (offline)
            this.offline.add(nodeId);
        else
            this.offline.delete(nodeId);
    }

    isOffline(nodeId) {
        return this.offline.has(nodeId);
    }

    _post(msg, source) {
        this.messageCount += 1;
        if (this.dropNext > 0) {
            this.dropNext -= 1;
            return;
        }
        if (this.isOffline(msg.from))
            return;
        queueMicrotask(() => {
            if (source.closed)
                return;
            for (const ep of Array.from(this.endpoints)) {
                if (ep === source || ep.closed)
                    continue;
                if (this.isOffline(ep.nodeId) || this.isOffline(msg.from))
                    continue;
                if (msg.t === "bcast" || msg.to === ep.nodeId)
                    ep._receive(cloneValue(msg));
            }
        });
    }

    _leave(endpoint) {
        this.endpoints.delete(endpoint);
    }
}

export class BroadcastNetwork {
    constructor(opts = {}) {
        const name = opts.channelName || "lenslite.cluster.v1";
        if (typeof BroadcastChannel !== "function")
            throw makeError("BroadcastChannel is unavailable in this runtime", "BROADCAST_UNAVAILABLE");
        this.kind = "broadcast";
        this.channelName = name;
        this.endpoints = new Set();
        this.offline = new Set();
        this.closed = false;
        this.stats = { sent: 0, received: 0, errors: 0 };
        this.channel = new BroadcastChannel(name);
        this.channel.onmessage = (ev) => this._receiveFromChannel(ev && ev.data);
        this.channel.onmessageerror = () => { this.stats.errors += 1; };
    }

    join(nodeId) {
        if (this.closed)
            throw makeError("cluster network is closed", "NETWORK_CLOSED");
        const endpoint = new ClusterEndpoint(this, nodeId);
        this.endpoints.add(endpoint);
        return endpoint;
    }

    close() {
        if (this.closed)
            return;
        this.closed = true;
        for (const ep of Array.from(this.endpoints)) {
            ep.closed = true;
            for (const p of ep.pending.values()) {
                try { clearTimeout(p.timer); } catch { /* ignore */ }
                try { p.reject(makeError("cluster network closed", "NETWORK_CLOSED")); } catch { /* ignore */ }
            }
            ep.pending.clear();
        }
        this.endpoints.clear();
        try { this.channel.close(); } catch { /* ignore */ }
    }

    setOffline(nodeId, offline = true) {
        if (offline)
            this.offline.add(nodeId);
        else
            this.offline.delete(nodeId);
    }

    _post(msg, source) {
        if (this.closed)
            return;
        this.stats.sent += 1;
        // BroadcastChannel does not deliver to the object that posted, so local
        // endpoints (none besides source in normal use) are not looped back.
        try {
            this.channel.postMessage(msg);
        }
        catch (err) {
            this.stats.errors += 1;
            throw makeError("cluster message could not be sent: " + (err && err.message ? err.message : String(err)), "POST_FAILED");
        }
    }

    _receiveFromChannel(msg) {
        if (this.closed || !msg || typeof msg !== "object")
            return;
        this.stats.received += 1;
        if (this.offline.has(msg.from))
            return;
        for (const ep of Array.from(this.endpoints)) {
            if (ep.closed)
                continue;
            if (this.offline.has(ep.nodeId))
                continue;
            // Ignore our own looped frames (other tabs with the same nodeId
            // still process them; duplicate identity handling is above this layer).
            ep._receive(msg);
        }
    }

    _leave(endpoint) {
        this.endpoints.delete(endpoint);
    }
}

/** Create the browser cross-tab network, or null when unsupported. */
export function createBrowserNetwork(opts = {}) {
    try {
        return new BroadcastNetwork(opts);
    }
    catch {
        return null;
    }
}

/** Deterministic memory network for tests. */
export function createMemoryNetwork(opts = {}) {
    return new MemoryNetwork(opts);
}
