// ringbuffer.js — RINGBUFFERS ARE YOUR REGISTRIES
// Pure JS, no deps, no C. Two primitives:
//   1) Array.push/pop IS your stack (LIFO)
//   2) RingBuffer IS your registry (bounded, O(1), overwrites oldest)
// Used both on host and compiled to RV64 via __ring_* kernel calls.

// --- Stack via Array push/pop (explicit) ---
export function createStack(initial = []) {
  const s = [...initial];
  return {
    push(v) { s.push(v); return s.length; },
    pop()   { return s.pop(); },
    peek()  { return s[s.length-1]; },
    get depth() { return s.length; },
    get raw() { return s; },
    toArray() { return [...s]; },
  };
}

// --- RingBuffer: circular queue + stack + registry ---
export class RingBuffer {
  constructor(capacity = 16) {
    if (capacity < 1) throw new Error('capacity >=1');
    this._cap = capacity |0;
    this._buf = new Array(this._cap);
    this._head = 0; // read index (oldest)
    this._tail = 0; // write index (next slot)
    this._len = 0;
  }
  get capacity() { return this._cap; }
  get length() { return this._len; }
  get available() { return this._cap - this._len; }
  get isFull() { return this._len === this._cap; }
  get isEmpty() { return this._len === 0; }

  // Stack semantics: push/pop at tail (LIFO)
  push(v) {
    // if full, overwrite oldest (ring) and advance head — registry semantics
    if (this._len === this._cap) {
      this._buf[this._tail] = v;
      this._tail = (this._tail + 1) % this._cap;
      this._head = this._tail; // oldest evicted, head follows tail
      return this._len;
    }
    this._buf[this._tail] = v;
    this._tail = (this._tail + 1) % this._cap;
    this._len++;
    return this._len;
  }
  pop() {
    if (this._len === 0) return undefined;
    this._tail = (this._tail - 1 + this._cap) % this._cap;
    const v = this._buf[this._tail];
    this._buf[this._tail] = undefined;
    this._len--;
    if (this._len === 0) { this._head = this._tail = 0; }
    return v;
  }
  // Queue semantics: shift from head (FIFO)
  shift() {
    if (this._len === 0) return undefined;
    const v = this._buf[this._head];
    this._buf[this._head] = undefined;
    this._head = (this._head + 1) % this._cap;
    this._len--;
    if (this._len === 0) { this._head = this._tail = 0; }
    return v;
  }
  peek() { // tail-1
    if (this._len === 0) return undefined;
    return this._buf[(this._tail - 1 + this._cap) % this._cap];
  }
  peekHead() { return this._len ? this._buf[this._head] : undefined; }
  get(i) {
    if (i < 0 || i >= this._len) return undefined;
    return this._buf[(this._head + i) % this._cap];
  }
  set(i, v) {
    if (i < 0 || i >= this._len) throw new RangeError('oob');
    this._buf[(this._head + i) % this._cap] = v;
  }
  toArray() {
    const out = new Array(this._len);
    for (let i=0;i<this._len;i++) out[i] = this._buf[(this._head + i) % this._cap];
    return out;
  }
  clear() { this._buf.fill(undefined); this._head=this._tail=this._len=0; }
  *[Symbol.iterator]() { for(let i=0;i<this._len;i++) yield this.get(i); }
}

// Registry backed by RingBuffer: bounded registry, evicts oldest (FIFO) when full.
// Map-like API but circular. This is "RINGBUFFERS ARE YOUR REGISTRIES".
export class RegistryRingBuffer {
  constructor(capacity = 64) {
    this.ring = new RingBuffer(capacity);
    this.map = new Map(); // id -> index query, but entries live in ring
  }
  register(id, value) {
    if (this.map.has(id)) {
      // update in place
      const idx = [...this.ring].findIndex(e => e && e.id === id);
      if (idx !== -1) this.ring.set(idx, { id, value });
      else { this.ring.push({ id, value }); }
      this.map.set(id, value);
      return value;
    }
    if (this.ring.isFull) {
      const evicted = this.ring.shift();
      if (evicted) this.map.delete(evicted.id);
    }
    this.ring.push({ id, value });
    this.map.set(id, value);
    return value;
  }
  get(id) { return this.map.get(id); }
  has(id) { return this.map.has(id); }
  delete(id) {
    const v = this.map.get(id);
    if (v === undefined && !this.map.has(id)) return false;
    // rebuild ring without id (O(n) but n==cap small)
    const kept = this.ring.toArray().filter(e => e.id !== id);
    this.ring.clear();
    for (const e of kept) this.ring.push(e);
    this.map.delete(id);
    return true;
  }
  list() { return this.ring.toArray().map(e => e.id); }
  values() { return this.ring.toArray(); }
  get size() { return this.ring.length; }
  get capacity() { return this.ring.capacity; }
}

export default RingBuffer;
