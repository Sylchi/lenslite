/**
 * Owned `process` object.
 *
 * There is no ambient process in the owned runtime. This object is a plain
 * record with the fields the compiler and CLI read: arguments, environment,
 * cwd, stdio sinks, exit status and a tick queue. Node installs a richer
 * adapter from `lib/platform/adapter.ms`; a browser keeps the defaults and may
 * replace the stdio sinks through `setStdio`.
 */

/** Thrown by {@link OwnedProcess.exit} so an embedder can unwind and return a status. */
export class ProcessExit extends Error {
  /** @param {number} code */
  constructor(code) {
    super(`process.exit(${code})`);
    this.name = 'ProcessExit';
    this.code = code;
  }
}

/** @param {string|Uint8Array} chunk @param {(text: string) => void} sink */
function emit(chunk, sink) {
  sink(typeof chunk === 'string' ? chunk : String(chunk));
}

/**
 * Send a stdio chunk to the embedding device.
 *
 * A freestanding embedder installs `globalThis.__MSR_WRITE`; a browser keeps
 * `console`. The `__MSR_STDIO` hook is only consulted when it is not the
 * process object itself, so the adapter in `platform/adapter.ms` can route
 * `env.write` here without recursing through `process.stdout`.
 * @param {'stdout'|'stderr'} name
 * @param {string} text
 */
function writeDevice(name, text) {
  const direct = globalThis.__MSR_WRITE;
  if (typeof direct === 'function') {
    direct(text, name);
    return;
  }
  const target = globalThis.__MSR_STDIO && globalThis.__MSR_STDIO[name];
  if (target && target !== globalThis.process?.[name] &&
      typeof target.write === 'function') {
    target.write(text);
    return;
  }
  const sink = name === 'stderr' ? globalThis.console?.error : globalThis.console?.log;
  if (typeof sink === 'function') {
    sink.call(globalThis.console, text.endsWith('\n') ? text.slice(0, -1) : text);
  }
}

export class OwnedProcess {
  /** @param {{argv?: string[], env?: Record<string,string>, platform?: string}} [options] */
  constructor(options = {}) {
    this.argv = options.argv ? [...options.argv] : [];
    this.env = options.env || Object.create(null);
    this.platform = options.platform || 'msr';
    this.arch = 'owned';
    this.version = '0.1.0';
    this.versions = Object.create(null);
    this.exitCode = 0;
    this.pid = 1;
    this.title = 'msr';
    this._cwd = '/';
    this._ticks = [];
    this._stdoutText = '';
    this._stderrText = '';
    this.stdout = this._sink('stdout');
    this.stderr = this._sink('stderr');
    this.stdin = {
      isTTY: false,
      readable: true,
      on() { return this; },
      once() { return this; },
      removeListener() { return this; },
      setEncoding() { return this; },
      pause() { return this; },
      resume() { return this; },
      read() { return null; },
    };
  }

  _sink(name) {
    const process = this;
    return {
      isTTY: false,
      columns: 80,
      write(chunk) {
        const text = String(chunk);
        if (name === 'stdout') {
          process._stdoutText += text;
          writeDevice('stdout', text);
        } else {
          process._stderrText += text;
          writeDevice('stderr', text);
        }
        return true;
      },
      end() { return this; },
      on() { return this; },
      once() { return this; },
      removeListener() { return this; },
    };
  }

  cwd() { return this._cwd; }
  chdir(dir) { this._cwd = String(dir || '/'); }

  /** @param {() => void} fn */
  nextTick(fn, ...args) {
    // No external microtask queue exists in our runtime. Ticks run when the
    // embedder drains them; a synchronous call is the honest fallback.
    this._ticks[this._ticks.length] = () => fn(...args);
    return this;
  }

  /** Run queued ticks. @returns {number} count executed */
  drainTicks() {
    let count = 0;
    while (this._ticks.length) {
      const tick = this._ticks.shift();
      tick();
      count++;
    }
    return count;
  }

  /** @param {number} [code] */
  exit(code = 0) {
    this.exitCode = Number(code) | 0;
    globalThis.__MSR_EXIT_CODE = this.exitCode;
    const exit = globalThis.__msr_native?.exit;
    if (typeof exit === 'function') exit(this.exitCode);
    throw new ProcessExit(this.exitCode);
  }

  /** @param {number} [code] */
  reallyExit(code = 0) { return this.exit(code); }

  /** @param {number} [time] */
  uptime() { return 0; }

  /**
   * Nanosecond clock. The owned runtime has no clock; an embedder that has one
   * replaces this method.
   * @param {[number, number]} [previous]
   * @returns {[number, number]}
   */
  hrtime(previous) {
    let seconds = 0;
    let nanos = 0;
    if (previous) {
      seconds = previous[0];
      nanos = previous[1];
    }
    return [seconds, nanos];
  }

  /** @returns {{rss: number, heapTotal: number, heapUsed: number, external: number}} */
  memoryUsage() { return { rss: 0, heapTotal: 0, heapUsed: 0, external: 0 }; }

  /** @param {string} [stream] @returns {string} */
  output(stream = 'stdout') {
    return stream === 'stdout' ? this._stdoutText : this._stderrText;
  }
}

/** @param {any} target @param {string[]} [argv] */
export function installProcess(target = globalThis, argv) {
  const process = new OwnedProcess({ argv: argv || target.__MSR_ARGV || [] });
  target.process = process;
  return process;
}

export { emit };
