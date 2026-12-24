/**
 * Owned file-descriptor identities and table.
 *
 * A descriptor number here is a declared identity, not a borrowed OS handle.
 * `Fd` records its number, kind, flags and the owned object it references.
 * `FdTable` allocates, duplicates, redirects and closes those records without
 * touching a host descriptor table.
 */

import { PassThrough } from './pipe.js';

export const STDIN = 0;
export const STDOUT = 1;
export const STDERR = 2;

/** A stable descriptor identity bound to an owned object. */
export class Fd {
  /**
   * @param {{number:number, kind?:string, name?:string, flags?:string|string[],
   *   object?:any, metadata?:object}} options
   */
  constructor(options) {
    const number = Number(options.number);
    if (!Number.isInteger(number) || number < 0) {
      throw new Error(`fd: invalid descriptor number ${options.number}`);
    }
    this.id = `fd:${number}`;
    this.number = number;
    this.kind = options.kind || 'stream';
    this.name = options.name || `fd${number}`;
    this.flags = Array.isArray(options.flags) ? [...options.flags] : String(options.flags || 'rw').split('');
    this.object = options.object || null;
    this.metadata = options.metadata ? { ...options.metadata } : {};
    this.opened = true;
  }

  get readable() { return this.opened && this.flags.includes('r'); }
  get writable() { return this.opened && this.flags.includes('w'); }

  /** @param {...any} args */
  read(...args) {
    this.requireOpen('read');
    if (!this.readable) throw new Error(`${this.id}: not readable`);
    return this.object.read(...args);
  }

  /** @param {...any} args */
  write(...args) {
    this.requireOpen('write');
    if (!this.writable) throw new Error(`${this.id}: not writable`);
    return this.object.write(...args);
  }

  /** @param {...any} args */
  ioctl(...args) {
    this.requireOpen('ioctl');
    if (typeof this.object.ioctl !== 'function') {
      throw new Error(`${this.id}: ioctl is not supported`);
    }
    return this.object.ioctl(...args);
  }

  close() {
    if (!this.opened) return false;
    this.opened = false;
    return true;
  }

  /** @param {string} operation */
  requireOpen(operation) {
    if (!this.opened) throw new Error(`${this.id}: ${operation} on a closed descriptor`);
  }

  toJSON() {
    return {
      id: this.id, number: this.number, kind: this.kind, name: this.name,
      flags: [...this.flags], opened: this.opened, metadata: { ...this.metadata },
    };
  }
}

/** An owned descriptor namespace with deterministic allocation. */
export class FdTable {
  /** @param {{id?:string, stdio?:boolean, first?:number}} [options] */
  constructor(options = {}) {
    this.id = options.id || 'fds';
    this.entries = new Map();
    this.released = [];
    this.next = options.first === undefined ? 3 : Number(options.first);
    if (options.stdio !== false) this.installStdio();
  }

  installStdio() {
    const specs = [
      [STDIN, 'stdin', 'r'],
      [STDOUT, 'stdout', 'w'],
      [STDERR, 'stderr', 'w'],
    ];
    this.entries.clear();
    this.next = 3;
    this.released = [];
    for (const [number, name, flags] of specs) {
      const stream = new PassThrough();
      stream.name = name;
      this.entries.set(number, new Fd({
        number, kind: name, name, flags, object: stream,
        metadata: { standard: true },
      }));
    }
    return this;
  }

  /** @returns {{stdin:Fd, stdout:Fd, stderr:Fd}} */
  get standard() {
    return {
      stdin: this.get(STDIN),
      stdout: this.get(STDOUT),
      stderr: this.get(STDERR),
    };
  }

  /** @param {any} object @param {object} [options] @returns {Fd} */
  open(object, options = {}) {
    let number;
    if (options.number !== undefined) {
      number = Number(options.number);
    } else {
      number = this.next;
      let reused = false;
      while (this.released.length > 0) {
        const candidate = this.released.shift();
        if (!this.entries.has(candidate)) {
          number = candidate;
          reused = true;
          break;
        }
      }
      if (!reused) this.next++;
    }
    if (this.entries.has(number)) throw new Error(`fd: descriptor ${number} is already open`);
    const releasedAt = this.released.indexOf(number);
    if (releasedAt >= 0) this.released.splice(releasedAt, 1);
    const entry = new Fd({ ...options, number, object });
    this.entries.set(number, entry);
    return entry;
  }

  /** @param {number} number @returns {Fd} */
  get(number) {
    const entry = this.entries.get(Number(number));
    if (!entry) throw new Error(`fd: descriptor ${number} is not open`);
    return entry;
  }

  /** @param {number} number @param {object} [options] @returns {Fd} */
  dup(number, options = {}) {
    const source = this.get(number);
    return this.open(source.object, { ...options, kind: source.kind, flags: [...source.flags] });
  }

  /**
   * Redirect `target` to the object referenced by `source`, preserving the
   * target's descriptor number identity.
   * @param {number} source @param {number} target
   */
  redirect(source, target) {
    const from = this.get(source);
    const to = Number(target);
    this.close(to);
    return this.open(from.object, {
      number: to,
      kind: from.kind,
      name: from.name,
      flags: [...from.flags],
      metadata: { ...from.metadata, redirectedFrom: from.number },
    });
  }

  /** @param {number} number @returns {Fd} */
  close(number) {
    const entry = this.get(number);
    entry.close();
    this.entries.delete(entry.number);
    if (!this.released.includes(entry.number)) this.released.push(entry.number);
    return entry;
  }

  /** @param {number} number @param {...any} args */
  read(number, ...args) { return this.get(number).read(...args); }

  /** @param {number} number @param {...any} args */
  write(number, ...args) { return this.get(number).write(...args); }

  /** @param {number} number @param {...any} args */
  ioctl(number, ...args) { return this.get(number).ioctl(...args); }

  /** Plain snapshot ordered by descriptor number. */
  snapshot() {
    return [...this.entries.values()]
      .sort((a, b) => a.number - b.number)
      .map((entry) => entry.toJSON());
  }
}

/** @param {{id?:string, stdio?:boolean, first?:number}} [options] */
export function createFdTable(options = {}) {
  return new FdTable(options);
}

export default createFdTable;
