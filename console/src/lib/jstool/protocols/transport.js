// transport.js — PURE JS KERNEL TRANSPORT — NO node:*, NO OS, NO SOCKET
// This IS the syscall layer. Two endpoints connected via paired memory queues.
// Browser is the OS — this is heap memory, not loopback TCP. Every byte goes through
// Uint8Array + DataView + Array. No host fd, no net, no dgram — pure JS heap.

export class MemoryChannel {
  constructor() {
    this.aToB = []; // Uint8Array chunks
    this.bToA = [];
    this.aClosed = false;
    this.bClosed = false;
    this.aListeners = [];
    this.bListeners = [];
  }
  // endpoint A writes -> B reads
  aWrite(data) {
    const u8 = toU8(data);
    this.aToB.push(u8);
    const listeners = this.bListeners.slice();
    for (const fn of listeners) fn(u8);
  }
  bWrite(data) {
    const u8 = toU8(data);
    this.bToA.push(u8);
    for (const fn of this.aListeners) fn(u8);
  }
  aOnData(fn) { this.aListeners.push(fn); }
  bOnData(fn) { this.bListeners.push(fn); }
  // drain all pending
  aDrain() { const all = concat(this.bToA); this.bToA = []; return all; }
  bDrain() { const all = concat(this.aToB); this.aToB = []; return all; }
  closeA() { this.aClosed = true; }
  closeB() { this.bClosed = true; }
}

export function createPairedTransports() {
  const ch = new MemoryChannel();
  const client = {
    write(data) { ch.aWrite(data); },
    onData(fn) { ch.aOnData(fn); },
    drain() { return ch.aDrain(); },
    close() { ch.closeA(); },
    _channel: ch, _side: 'a'
  };
  const server = {
    write(data) { ch.bWrite(data); },
    onData(fn) { ch.bOnData(fn); },
    drain() { return ch.bDrain(); },
    close() { ch.closeB(); },
    _channel: ch, _side: 'b'
  };
  return { client, server, channel: ch };
}

// Pure kernel socket table — fd -> transport
export class SocketTable {
  constructor() {
    this.nextFd = 100;
    this.table = new Map(); // fd -> { transport, kind, addr }
  }
  alloc(transport, kind = 'tcp', addr = null) {
    const fd = this.nextFd++;
    this.table.set(fd, { transport, kind, addr });
    return fd;
  }
  get(fd) { return this.table.get(fd) || null; }
  close(fd) { const e = this.table.get(fd); if (e) { try { e.transport.close(); } catch {} this.table.delete(fd);} }
  list() { return [...this.table.entries()].map(([fd, v]) => ({ fd, kind: v.kind, addr: v.addr })); }
}

function toU8(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (typeof data === 'string') return new TextEncoder().encode(data);
  if (Array.isArray(data)) return Uint8Array.from(data);
  return new TextEncoder().encode(String(data));
}
function concat(arrs) {
  let len = 0; for (const a of arrs) len += a.length;
  const out = new Uint8Array(len);
  let o = 0; for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}

export default { MemoryChannel, createPairedTransports, SocketTable };
