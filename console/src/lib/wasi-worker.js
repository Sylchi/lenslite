/* LensLite WASI Preview 1 worker.
 *
 * Executes a wasm32-wasip1 module off the main thread so blocking stdin reads
 * and blocking USB transfers never freeze the console. WASI file descriptors
 * 0/1/2 are wired to a shared-memory stdin mailbox and a line-streamed stdout.
 * The `lens` host module exposes WebUSB capabilities to the guest by parking
 * the worker on Atomics.wait while the page performs the async WebUSB call.
 */
let usbSab = null;
let usbData = null;
let usbCtrl = null;
let stdinSab = null;
let stdinCtrl = null;
let stdinData = null;
let stdinQueue = [];
let stdinOffset = 0;
let stdinSeq = 0;
let stdinClosed = false;
let memory = null;
let outText = "";
let argv = [];
let envv = [];
let EXIT = { __wasiExit: true };
let finished = false;
const sleepInt32 = new Int32Array(new SharedArrayBuffer(4));
const decoder = new TextDecoder();
const encoder = new TextEncoder();

function post(msg) {
  try { self.postMessage(msg); } catch { /* ignore */ }
}

function readCString(ptr, max = 512) {
  try {
    const base = ptr >>> 0;
    let len = 0;
    while (len < max && new Uint8Array(memory.buffer)[base + len] !== 0) len++;
    return decoder.decode(new Uint8Array(memory.buffer, base, len));
  } catch {
    return "";
  }
}

function flushStdout() {
  if (!outText) return;
  post({ type: "stdout", line: outText });
  outText = "";
}

function guestU8(ptr, len) {
  return new Uint8Array(memory.buffer, ptr >>> 0, len >>> 0);
}

/* Host CSPRNG bridge for WASI random_get. This is an external browser/worker
 * dependency, not an owned entropy source: if crypto.getRandomValues is
 * missing or throws, random_get returns EIO instead of falling back to
 * Math.random or zeros. */
function hostEntropyFill(bytes) {
  const c = typeof crypto !== "undefined" ? crypto : null;
  if (!c || typeof c.getRandomValues !== "function") return false;
  try {
    for (let offset = 0; offset < bytes.length; offset += 65536) {
      const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + 65536));
      if (chunk.buffer instanceof SharedArrayBuffer) {
        const temp = new Uint8Array(chunk.length);
        c.getRandomValues(temp);
        chunk.set(temp);
      }
      else {
        c.getRandomValues(chunk);
      }
    }
    return true;
  }
  catch {
    return false;
  }
}

function readGuestString(ptr, len) {
  return decoder.decode(guestU8(ptr, len));
}

/* ---------------- lens host module ---------------- */
function usbCall(op, handle, ep, len, timeout) {
  Atomics.store(usbCtrl, 1, op);
  Atomics.store(usbCtrl, 2, handle | 0);
  Atomics.store(usbCtrl, 3, ep | 0);
  Atomics.store(usbCtrl, 4, len | 0);
  Atomics.store(usbCtrl, 6, timeout | 0);
  Atomics.store(usbCtrl, 5, -999);
  Atomics.store(usbCtrl, 0, 1);
  Atomics.notify(usbCtrl, 0);
  const waitMs = Math.max(4000, (timeout | 0) + 25000);
  while (Atomics.load(usbCtrl, 0) === 1) {
    Atomics.wait(usbCtrl, 0, 1, waitMs);
  }
  const result = Atomics.load(usbCtrl, 5);
  // state 2 means the page answered; reset to idle for the next request.
  Atomics.store(usbCtrl, 0, 0);
  return result;
}

const lensImports = {
  usb_list(ptr, cap) {
    const n = usbCall(8, 0, 0, 0, 0);
    if (n < 0) return n;
    const bytes = new Uint8Array(usbData.buffer, 0, Math.min(n, cap | 0));
    guestU8(ptr, bytes.length).set(bytes);
    return bytes.length;
  },
  usb_open(index) {
    return usbCall(1, index | 0, 0, 0, 0);
  },
  usb_close(handle) {
    usbCall(2, handle | 0, 0, 0, 0);
    return 0;
  },
  usb_reset(handle) {
    const r = usbCall(3, handle | 0, 0, 0, 0);
    return r < 0 ? -1 : 0;
  },
  usb_release(handle) {
    usbCall(4, handle | 0, 0, 0, 0);
    return 0;
  },
  usb_bulk_out(handle, ep, ptr, len) {
    const n = len | 0;
    if (n <= 0 || n > usbData.length) return -1;
    usbData.set(guestU8(ptr, n), 0);
    const r = usbCall(5, handle | 0, ep | 0, n, 0);
    return r < 0 ? -1 : r;
  },
  usb_bulk_in(handle, ep, ptr, cap, timeout_ms) {
    const c = Math.min(cap | 0, usbData.length);
    if (c <= 0) return -1;
    const r = usbCall(6, handle | 0, ep | 0, c, timeout_ms | 0);
    if (r < 0) return -1;
    if (r > 0) {
      const bytes = new Uint8Array(usbData.buffer, 0, Math.min(r, c));
      guestU8(ptr, bytes.length).set(bytes);
    }
    return r;
  },
  usb_last_error(ptr, cap) {
    const n = usbCall(7, 0, 0, 0, 0);
    if (n <= 0) return 0;
    const bytes = new Uint8Array(usbData.buffer, 0, Math.min(n, cap | 0));
    guestU8(ptr, bytes.length).set(bytes);
    return bytes.length;
  },
  host_log(ptr, len) {
    try {
      const text = readGuestString(ptr, len);
      post({ type: "log", text });
    } catch { /* ignore */ }
  },
};

/* ---------------- WASI Preview 1 host ---------------- */
function memView() {
  return new DataView(memory.buffer);
}

function writeU32(ptr, value) {
  memView().setUint32(ptr >>> 0, value >>> 0, true);
}

function fillStdinQueue() {
  if (!stdinClosed && Atomics.load(stdinCtrl, 2)) {
    stdinClosed = true;
  }
  // Jump over any sequence of lines already published to the SAB.
  let seq = Atomics.load(stdinCtrl, 0);
  Atomics.wait(stdinCtrl, 0, seq, 0);
  return seq;
}

function waitForStdinLine() {
  for (;;) {
    if (Atomics.load(stdinCtrl, 2)) {
      stdinClosed = true;
      return false;
    }
    const cur = Atomics.load(stdinCtrl, 0);
    if (cur !== stdinSeq) {
      const len = Atomics.load(stdinCtrl, 1) | 0;
      stdinSeq = cur;
      if (len < 0 || len > 8192) return false;
      stdinQueue.push(stdinData.slice(0, len));
      return true;
    }
    // Park until the page publishes a line (or 250ms passes so a close flag is noticed).
    Atomics.wait(stdinCtrl, 0, stdinSeq, 250);
  }
}

function readStdinInto(iovsPtr, iovsLen, nreadPtr) {
  let written = 0;
  for (let i = 0; i < (iovsLen | 0); i++) {
    const base = (iovsPtr >>> 0) + i * 8;
    const ptr = memView().getUint32(base, true) >>> 0;
    const len = memView().getUint32(base + 4, true) >>> 0;
    if (!stdinQueue.length) {
      if (stdinClosed || !waitForStdinLine()) break;
    }
    while (len > written && stdinQueue.length) {
      const head = stdinQueue[0];
      const avail = head.length - stdinOffset;
      if (avail <= 0) {
        stdinQueue.shift();
        stdinOffset = 0;
        continue;
      }
      const take = Math.min(avail, len - written);
      guestU8(ptr + written, take).set(head.subarray(stdinOffset, stdinOffset + take));
      stdinOffset += take;
      written += take;
    }
    if (written >= len) break;
  }
  if (nreadPtr) writeU32(nreadPtr, written);
  return 0;
}

function writeStdout(iovsPtr, iovsLen, nwrittenPtr) {
  let total = 0;
  for (let i = 0; i < (iovsLen | 0); i++) {
    const base = (iovsPtr >>> 0) + i * 8;
    const ptr = memView().getUint32(base, true) >>> 0;
    const len = memView().getUint32(base + 4, true) >>> 0;
    if (!len) continue;
    const text = readGuestString(ptr, len);
    total += len;
    if (text) {
      outText += text;
      let nl;
      while ((nl = outText.indexOf("\n")) >= 0) {
        const line = outText.slice(0, nl).replace(/\r$/, "");
        outText = outText.slice(nl + 1);
        post({ type: "stdout", line });
      }
      if (outText.length > 65536) {
        post({ type: "stdout", line: outText });
        outText = "";
      }
    }
  }
  if (nwrittenPtr) writeU32(nwrittenPtr, total);
  return 0;
}

function writeStrings(strings, argvPtr, bufPtr, sizesPtr) {
  const view = memView();
  let cursor = bufPtr >>> 0;
  for (let i = 0; i < strings.length; i++) {
    const bytes = encoder.encode(strings[i]);
    guestU8(cursor, bytes.length).set(bytes);
    if (argvPtr) view.setUint32((argvPtr >>> 0) + i * 4, cursor, true);
    guestU8(cursor + bytes.length, 1)[0] = 0;
    cursor += bytes.length + 1;
  }
  if (sizesPtr) view.setUint32(sizesPtr >>> 0, strings.length, true);
  return 0;
}

const wasi = {
  args_sizes_get(argcPtr, argvBufSizePtr) {
    writeU32(argcPtr, argv.length);
    writeU32(argvBufSizePtr, argv.reduce((n, a) => n + encoder.encode(a).length + 1, 0));
    return 0;
  },
  args_get(argvPtr, argvBufPtr) {
    return writeStrings(argv, argvPtr, argvBufPtr, 0);
  },
  environ_sizes_get(countPtr, bufSizePtr) {
    writeU32(countPtr, envv.length);
    writeU32(bufSizePtr, envv.reduce((n, a) => n + encoder.encode(a).length + 1, 0));
    return 0;
  },
  environ_get(envPtr, envBufPtr) {
    return writeStrings(envv, envPtr, envBufPtr, 0);
  },
  clock_res_get(id, resPtr) {
    memView().setBigUint64(resPtr >>> 0, id === 0 ? 1000000n : 1000n, true);
    return 0;
  },
  clock_time_get(id, _precision, timePtr) {
    const ns = id === 0 ? BigInt(Date.now()) * 1000000n : BigInt(Math.round(performance.now() * 1e6));
    memView().setBigUint64(timePtr >>> 0, ns, true);
    return 0;
  },
  random_get(ptr, len) {
    return hostEntropyFill(guestU8(ptr, len)) ? 0 : 29; // EIO when host CSPRNG is unavailable
  },
  fd_write(fd, iovsPtr, iovsLen, nwrittenPtr) {
    if (fd === 1 || fd === 2) return writeStdout(iovsPtr, iovsLen, nwrittenPtr);
    if (nwrittenPtr) writeU32(nwrittenPtr, 0);
    return 0;
  },
  fd_read(fd, iovsPtr, iovsLen, nreadPtr) {
    if (fd === 0) return readStdinInto(iovsPtr, iovsLen, nreadPtr);
    if (nreadPtr) writeU32(nreadPtr, 0);
    return 8; // EBADF
  },
  fd_close() { return 0; },
  fd_seek() { return 70; },
  fd_fdstat_get(fd, bufPtr) {
    // filetype = character device (2) for stdio
    const b = bufPtr >>> 0;
    guestU8(b, 24).fill(0);
    if (fd <= 2) guestU8(b, 1)[0] = 2;
    memView().setUint16(b + 4, 0, true); // fdflags
    memView().setBigUint64(b + 8, 0xffffffffn, true);
    memView().setBigUint64(b + 16, 0xffffffffn, true);
    return 0;
  },
  fd_fdstat_set_flags() { return 0; },
  fd_prestat_get() { return 8; },
  fd_prestat_dir_name() { return 8; },
  path_open() { return 8; },
  sched_yield() { return 0; },
  poll_oneoff(inPtr, outPtr, nsubscriptions, neventsPtr) {
    const n = nsubscriptions | 0;
    if (n <= 0) {
      if (neventsPtr) writeU32(neventsPtr, 0);
      return 22; // EINVAL
    }
    const view = memView();
    const nowFor = (clockId) => clockId === 0
      ? BigInt(Date.now()) * 1000000n
      : BigInt(Math.round(performance.now() * 1e6));
    const subs = [];
    for (let i = 0; i < n; i++) {
      const base = (inPtr >>> 0) + i * 48;
      const userdata = view.getBigUint64(base, true);
      const type = guestU8(base + 8, 1)[0];
      if (type !== 0) {
        // Only clock subscriptions are implemented; report unsupported for fd waits.
        subs.push({ userdata, type, error: 52, clockId: 0, deadline: null });
        continue;
      }
      const clockId = view.getUint32(base + 16, true);
      let timeout = view.getBigUint64(base + 24, true);
      const flags = view.getUint16(base + 40, true);
      if ((flags & 1) === 0) timeout += nowFor(clockId); // relative unless ABSTIME
      subs.push({ userdata, type: 0, error: 0, clockId, deadline: timeout });
    }
    // Park the dedicated module worker until the earliest clock subscription is due.
    for (;;) {
      let minWaitNs = null;
      let readyClocks = 0;
      for (const sub of subs) {
        if (sub.deadline === null) continue;
        const remaining = sub.deadline - nowFor(sub.clockId);
        if (remaining <= 0n) { readyClocks++; continue; }
        if (minWaitNs === null || remaining < minWaitNs) minWaitNs = remaining;
      }
      if (readyClocks > 0 || minWaitNs === null) break;
      const ms = Math.max(1, Math.min(Math.ceil(Number(minWaitNs) / 1e6), 3600000));
      Atomics.wait(sleepInt32, 0, 0, ms);
    }
    let count = 0;
    for (const sub of subs) {
      if (sub.deadline !== null && sub.deadline - nowFor(sub.clockId) > 0n) continue;
      const ebase = (outPtr >>> 0) + count * 32;
      guestU8(ebase, 32).fill(0);
      view.setBigUint64(ebase, sub.userdata, true);
      view.setUint16(ebase + 8, sub.error, true);
      view.setUint8(ebase + 10, sub.type);
      count++;
    }
    if (neventsPtr) writeU32(neventsPtr, count);
    return 0;
  },
  proc_exit(code) {
    finished = true;
    flushStdout();
    post({ type: "exit", code: code | 0 });
    throw EXIT;
  },
};

function buildStdinWait() {
  // Nothing: waitForStdinLine handles the SAB directly.
}

self.onmessage = async (ev) => {
  const msg = ev.data || {};
  if (msg.type === "stdin") {
    // Page may also nudge via postMessage; the data itself lives in the SAB.
    return;
  }
  if (msg.type !== "init") return;
  usbSab = msg.usbSab;
  stdinSab = msg.stdinSab;
  usbData = new Uint8Array(usbSab, 0, 65536);
  usbCtrl = new Int32Array(usbSab, 65536, 16);
  stdinCtrl = new Int32Array(stdinSab, 0, 8);
  stdinData = new Uint8Array(stdinSab, 32);
  argv = Array.isArray(msg.argv) ? msg.argv.map((a) => String(a)) : ["fingerprint-daemon", ...(msg.args || [])];
  envv = msg.env || [];
  stdinQueue = [];
  stdinOffset = 0;
  stdinSeq = Atomics.load(stdinCtrl, 0);
  stdinClosed = false;
  outText = "";
  try {
    const imports = {
      wasi_snapshot_preview1: wasi,
      lens: lensImports,
      env: {
        // AssemblyScript modules compiled with the stub runtime import
        // env.abort for bounds/runtime traps. Report it as a guest error
        // instead of letting the worker die.
        abort(msgPtr, filePtr, line, col) {
          const message = msgPtr ? readCString(msgPtr) : "abort";
          const file = filePtr ? readCString(filePtr) : "index.ts";
          post({ type: "error", error: "AssemblyScript abort: " + message + " (" + file + ":" + (line | 0) + ":" + (col | 0) + ")" });
          throw new Error("abort");
        },
      },
    };
    const { instance } = await WebAssembly.instantiate(msg.wasm, imports);
    memory = instance.exports.memory;
    post({ type: "started" });
    try {
      instance.exports._start();
      if (!finished) {
        flushStdout();
        post({ type: "exit", code: 0 });
      }
    } catch (e) {
      if (e !== EXIT) {
        flushStdout();
        post({ type: "error", error: String(e && e.stack ? e.stack : e) });
      }
    }
  } catch (e) {
    post({ type: "error", error: String(e && e.stack ? e.stack : e) });
  }
};
