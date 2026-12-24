/**
 * Machine environment for the portable core.
 *
 * Nothing in the compiler reads an ambient runtime global. The portable default is
 * a working directory of `/`, no stdio sink is installed and no file reader;
 * a platform adapter installs what it can provide. `lib/platform/adapter.ms` wires
 * the cwd, streams and filesystem here, and browser callers can keep the
 * defaults or install their own sinks with {@link setStdio}.
 *
 * When no sink is installed, `write()` falls back to the console. A browser's
 * developer console and a device's UART are both stdout: the process boundary
 * is the thing that matters, not whether the bytes land in a terminal.
 *
 * There is deliberately no environment-variable reader: switches are arguments
 * (`lib/debug.js`), so a build cannot inherit hidden state.
 */

/** @type {() => string} */
let cwdSource = () => globalThis.__MSR_CWD || '/';

/** @type {((text: string, stream: 'stdout'|'stderr') => void)|null} */
let stdio = null;

/** @type {((path: string) => string)|null} */
let reader = null;

/**
 * Install the working-directory source. The adapter owns the policy; the core
 * only asks for a string.
 * @param {(() => string)|null} fn
 */
export function setCwdSource(fn) {
  cwdSource = typeof fn === 'function' ? fn : () => '/';
}

/** @returns {string} */
export function cwd() {
  try {
    const value = cwdSource();
    return typeof value === 'string' && value ? value : '/';
  } catch {
    return '/';
  }
}

/**
 * Set the embedder working directory used when no adapter is installed.
 * @param {string} dir
 */
export function setCwd(dir) {
  globalThis.__MSR_CWD = String(dir || '/');
}

/**
 * Install a diagnostic sink. The adapter receives text and the stream name;
 * the default sink is `globalThis.__MSR_STDIO` when an embedder provides it.
 * @param {((text: string, stream: 'stdout'|'stderr') => void)|null} fn
 */
export function setStdio(fn) {
  stdio = typeof fn === 'function' ? fn : null;
}

/**
 * Best-effort diagnostic output. Never throws when no stdio exists.
 * @param {unknown} text
 * @param {'stdout'|'stderr'} [stream]
 */
export function write(text, stream = 'stderr') {
  const value = String(text);
  if (stdio) {
    try {
      stdio(value, stream);
      return;
    } catch {
      // fall through to the embedder sink
    }
  }
  const target = globalThis.__MSR_STDIO?.[stream];
  if (target && typeof target.write === 'function') {
    target.write(value);
    return;
  }
  // Browser and embedded consoles are the default stdio device. `console.log`
  // is one line-oriented call, so strip the newline `write()` callers already
  // provide and let the console add it back.
  const sink = stream === 'stderr' ? globalThis.console?.error : globalThis.console?.log;
  if (typeof sink === 'function') {
    sink.call(globalThis.console, value.endsWith('\n') ? value.slice(0, -1) : value);
  }
}

/**
 * Install (or clear) the optional file reader.
 * @param {((path: string) => string)|null} fn
 */
export function setSystemFileReader(fn) {
  reader = typeof fn === 'function' ? fn : null;
}

/**
 * Read a file through the installed reader, or return `null` when none is installed or the read
 * fails. Callers must treat this as optional capability probing.
 * @param {string} path
 * @returns {string|null}
 */
export function readSystemText(path) {
  if (!reader) return null;
  try {
    return reader(path);
  } catch {
    return null;
  }
}
