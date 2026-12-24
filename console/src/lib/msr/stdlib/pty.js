/**
 * Owned TTY and PTY byte streams.
 *
 * This module is pure in-memory terminal machinery: a `Tty` applies an explicit
 * line discipline to bytes, and `createPty()` joins a master endpoint to a TTY
 * slave. Nothing here opens a device, reads `/dev/pts`, installs a signal
 * handler or calls into an operating system. Callers supply bytes; this module
 * supplies the deterministic state transitions.
 */

import { toBytes, utf8Encode } from './bytes.js';
import { EventEmitter } from './socket.js';
import { resolveSignal } from '../runtime/signal.js';
import { Device } from '../runtime/device.js';

/** @param {any} value @returns {Uint8Array} */
function termBytes(value) {
  if (value == null) return new Uint8Array(0);
  if (typeof value === 'string') return utf8Encode(value);
  if (typeof value === 'number') return utf8Encode(String(value));
  return toBytes(value);
}

let ptySequence = 0;

const CTRL_C = 0x03;
const CTRL_D = 0x04;
const CTRL_Z = 0x1a;
const BACKSPACE = new Set([0x08, 0x7f]);

/**
 * A terminal line discipline over byte streams.
 *
 * `feed(bytes)` delivers keyboard bytes from the master side. `write(bytes)`
 * delivers program output to the display side. Both are explicit: no device or
 * host terminal is consulted.
 */
export class Tty extends EventEmitter {
  /** @param {{canonical?:boolean, echo?:boolean, icrnl?:boolean, onlcr?:boolean,
   *   maxLineBytes?:number, rows?:number, cols?:number,
   *   onOutput?:function(Uint8Array):void}} [options] */
  constructor(options = {}) {
    super();
    this.options = { ...options };
    this.canonical = options.canonical !== false;
    this.echo = options.echo !== false;
    this.icrnl = options.icrnl !== false;
    this.onlcr = options.onlcr !== false;
    this.maxLineBytes = options.maxLineBytes ?? 4096;
    this.rows = options.rows ?? 24;
    this.cols = options.cols ?? 80;
    this.line = new Uint8Array(0);
    this.echoLine = new Uint8Array(0);
    this.ended = false;
  }

  /** @returns {boolean} */
  get isTTY() { return true; }

  /**
   * Program output. Emit it on `output` and hand it to the optional sink.
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]|string} chunk
   */
  write(chunk) {
    let bytes = termBytes(chunk);
    if (this.onlcr) {
      const out = [];
      for (let i = 0; i < bytes.length; i += 1) {
        if (bytes[i] === 0x0a) out.push(0x0d, 0x0a);
        else out.push(bytes[i]);
      }
      bytes = Uint8Array.from(out);
    }
    if (bytes.length === 0) return true;
    this.emit('output', bytes);
    if (typeof this.options.onOutput === 'function') this.options.onOutput(bytes);
    return true;
  }

  /** Keyboard input from the master side. @param {any} chunk */
  feed(chunk) {
    if (this.ended) return;
    const bytes = termBytes(chunk);
    for (let i = 0; i < bytes.length; i += 1) {
      let byte = bytes[i];
      if (byte === 0x0d && this.icrnl) byte = 0x0a;

      if (byte === CTRL_C || byte === CTRL_Z) {
        const signal = byte === CTRL_C ? 'SIGINT' : 'SIGTSTP';
        if (this.echo) {
          this.echoLine = new Uint8Array(0);
          this.write(`^${byte === CTRL_C ? 'C' : 'Z'}\n`);
        }
        this.line = new Uint8Array(0);
        this.emit('signal', resolveSignal(signal));
        continue;
      }
      if (byte === CTRL_D) {
        if (this.canonical && this.line.length > 0) {
          this.deliverLine(false);
        }
        this.ended = true;
        this.emit('end');
        continue;
      }
      if (this.canonical && BACKSPACE.has(byte)) {
        if (this.line.length > 0) {
          this.line = this.line.subarray(0, this.line.length - 1);
          if (this.echo) {
            this.echoLine = this.echoLine.subarray(0, Math.max(0, this.echoLine.length - 1));
            this.write('\b \b');
          }
        }
        continue;
      }
      if (this.canonical) {
        if (byte === 0x0a) {
          this.deliverLine(true);
          continue;
        }
        if (this.line.length < this.maxLineBytes) {
          const next = new Uint8Array(this.line.length + 1);
          next.set(this.line);
          next[this.line.length] = byte;
          this.line = next;
          if (this.echo) {
            const echoed = new Uint8Array(this.echoLine.length + 1);
            echoed.set(this.echoLine);
            echoed[this.echoLine.length] = byte;
            this.echoLine = echoed;
          }
        }
        continue;
      }
      if (this.echo) this.write(Uint8Array.of(byte));
      this.emit('data', Uint8Array.of(byte));
    }
  }

  /** @param {boolean} newline */
  deliverLine(newline) {
    const line = this.line;
    const echoed = this.echoLine;
    this.line = new Uint8Array(0);
    this.echoLine = new Uint8Array(0);
    const bytes = newline
      ? concatBytes(line, Uint8Array.of(0x0a))
      : line;
    if (this.echo && newline) this.write(concatBytes(echoed, Uint8Array.of(0x0a)));
    if (bytes.length > 0) this.emit('data', bytes);
  }

  /** @param {number} rows @param {number} cols */
  resize(rows, cols) {
    this.rows = Number(rows) || this.rows;
    this.cols = Number(cols) || this.cols;
    this.emit('resize', { rows: this.rows, cols: this.cols });
    return this;
  }

  end() {
    if (this.ended) return;
    this.ended = true;
    this.emit('end');
  }
}

/** @param {Uint8Array} a @param {Uint8Array} b */
function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/**
 * Create a paired PTY. Master writes feed the slave's line discipline; slave
 * output is delivered on the master as `data`. Signals and resizes are passed
 * through as first-class events.
 *
 * @param {{canonical?:boolean, echo?:boolean, icrnl?:boolean, onlcr?:boolean,
 *   maxLineBytes?:number, rows?:number, cols?:number}} [options]
 */
export function createPty(options = {}) {
  const pty = {
    id: options.id || `pty:${ptySequence++}`,
    master: null,
    slave: null,
    close() {
      pty.slave.end();
      pty.master.emit('close');
    },
  };
  const master = new EventEmitter();
  const slave = new Tty({
    ...options,
    onOutput: (bytes) => master.emit('data', bytes),
  });
  slave.on('signal', (signal) => {
    master.emit('signal', signal);
    if (options.signals && typeof options.signals.raise === 'function') {
      options.signals.raise(signal, options.signalContext || {});
    }
  });
  slave.on('resize', (size) => master.emit('resize', size));

  master.isTTY = true;
  master.write = (bytes) => {
    slave.feed(bytes);
    return true;
  };
  master.end = () => slave.end();
  master.resize = (rows, cols) => slave.resize(rows, cols);

  pty.master = master;
  pty.slave = slave;
  return pty;
}

/**
 * Give a PTY explicit device and descriptor identities.
 *
 * The master device reads terminal output and writes keyboard input. The slave
 * device reads canonical lines and writes program output. Both operations are
 * owned `Function` records, so callers reference ids instead of host devices.
 *
 * @param {ReturnType<typeof createPty>} pty
 * @param {{devices?:any, fds?:any, register?:boolean, open?:boolean}} [options]
 */
export function attachPty(pty, options = {}) {
  const masterQueue = [];
  const slaveQueue = [];
  pty.master.on('data', (bytes) => masterQueue.push(bytes));
  pty.slave.on('data', (bytes) => slaveQueue.push(bytes));

  const spec = [
    {
      side: 'master',
      kind: 'pty-master',
      operations: {
        read: () => masterQueue.shift() || null,
        write: (bytes) => pty.master.write(bytes),
        resize: (rows, cols) => pty.master.resize(rows, cols),
      },
    },
    {
      side: 'slave',
      kind: 'pty-slave',
      operations: {
        read: () => slaveQueue.shift() || null,
        write: (bytes) => pty.slave.write(bytes),
        input: (bytes) => pty.slave.feed(bytes),
        resize: (rows, cols) => pty.slave.resize(rows, cols),
      },
    },
  ];
  const result = {};
  for (const entry of spec) {
    const device = new Device({
      id: `device:pty:${pty.id}:${entry.side}`,
      name: `${pty.id}-${entry.side}`,
      kind: entry.kind,
      description: `owned ${entry.side} endpoint of ${pty.id}`,
      operations: entry.operations,
      metadata: { pty: pty.id, side: entry.side },
    });
    let opened = { device, handle: null, fd: null };
    if (options.devices && options.register !== false) options.devices.register(device);
    if (options.fds && options.open !== false) {
      opened = options.devices
        ? options.devices.openFd(options.fds, device, {
          name: device.name,
          kind: entry.kind,
          flags: entry.side === 'master' ? 'rw' : 'rw',
        })
        : (() => {
          const handle = device.open();
          return {
            device,
            handle,
            fd: options.fds.open(handle, { kind: entry.kind, name: device.name }),
          };
        })();
    }
    result[entry.side] = opened;
  }
  return result;
}

export default createPty;
