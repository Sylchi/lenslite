/**
 * WebAssembly runtime helpers.
 *
 * The native backends use a freestanding syscall runtime. wasm has no syscalls,
 * so this module supplies the same helpers as generated wasm functions and
 * imports only two runtime primitives. Two import ABIs are supported:
 *
 *   env.write(fd, ptr, len) -> i32          (default)
 *   env.exit(code)
 *
 *   wasi_snapshot_preview1.fd_write(fd, iovs, iovs_len, nwritten) -> i32
 *   wasi_snapshot_preview1.proc_exit(code)  (--wasi)
 *
 * Everything else (memcpy, string length, integer/float formatting, a bump
 * allocator) lives in the module so a compiled program is self-contained apart
 * from stdout/stderr and process exit.
 */

import { Code } from './encode.js';

/** Scratch buffers live in the reserved page below the data segment. */
export const CHAR_BUF = 512;
export const NUM_BUF = 576;
/** iovec and byte-count scratch used by the WASI `fd_write` adapter. */
export const IOVEC = 32;
export const NWRITTEN = 48;

/** Fixed signatures for the helpers generated code calls. */
export const RUNTIME_SIGNATURES = Object.freeze({
  __write: { params: ['i64', 'i64', 'i64'], results: ['i64'] },
  __exit: { params: ['i64'], results: [] },
  __abort: { params: [], results: [] },
  __memcpy: { params: ['i64', 'i64', 'i64'], results: ['i64'] },
  __memset: { params: ['i64', 'i64', 'i64'], results: ['i64'] },
  __strlen: { params: ['i64'], results: ['i64'] },
  __strcmp: { params: ['i64', 'i64'], results: ['i64'] },
  __strcpy: { params: ['i64', 'i64'], results: ['i64'] },
  __strncpy: { params: ['i64', 'i64', 'i64'], results: ['i64'] },
  __strcat: { params: ['i64', 'i64'], results: ['i64'] },
  __strcat_c: { params: ['i64', 'i64'], results: ['i64'] },
  __strncat: { params: ['i64', 'i64', 'i64'], results: ['i64'] },
  __strncmp: { params: ['i64', 'i64', 'i64'], results: ['i64'] },
  __strchr: { params: ['i64', 'i64'], results: ['i64'] },
  __strrchr: { params: ['i64', 'i64'], results: ['i64'] },
  __strstr: { params: ['i64', 'i64'], results: ['i64'] },
  __strdup: { params: ['i64'], results: ['i64'] },
  __memchr: { params: ['i64', 'i64', 'i64'], results: ['i64'] },
  __memcmp: { params: ['i64', 'i64', 'i64'], results: ['i64'] },
  __memmove: { params: ['i64', 'i64', 'i64'], results: ['i64'] },
  __atoi: { params: ['i64'], results: ['i64'] },
  __atol: { params: ['i64'], results: ['i64'] },
  __strtol: { params: ['i64', 'i64', 'i64'], results: ['i64'] },
  __abs: { params: ['i64'], results: ['i64'] },
  __labs: { params: ['i64'], results: ['i64'] },
  __calloc: { params: ['i64', 'i64'], results: ['i64'] },
  __realloc: { params: ['i64', 'i64'], results: ['i64'] },
  __print_char: { params: ['i64'], results: [] },
  __print_str: { params: ['i64'], results: [] },
  __print_radix: { params: ['i64', 'i64', 'i64', 'i64', 'i64'], results: [] },
  __print_int: { params: ['i64', 'i64', 'i64'], results: [] },
  __print_uint: { params: ['i64', 'i64', 'i64'], results: [] },
  __print_hex: { params: ['i64', 'i64', 'i64'], results: [] },
  __print_HEX: { params: ['i64', 'i64', 'i64'], results: [] },
  __print_oct: { params: ['i64', 'i64', 'i64'], results: [] },
  __print_ptr: { params: ['i64'], results: [] },
  __print_float: { params: ['f64', 'i64'], results: [] },
  __malloc: { params: ['i64'], results: ['i64'] },
  __free: { params: ['i64'], results: [] },
});

/**
 * Declare and define every runtime helper.
 *
 * @param {import('./module.js').WasmModule} wasm
 * @param {{
 *   writeImport?: number,
 *   exitImport?: number,
 *   wasiWrite?: number,
 *   wasiExit?: number,
 *   heapGlobal: number,
 *   heapEndGlobal: number,
 * }} cfg
 * @returns {Map<string, number>}
 */
export function installRuntime(wasm, cfg) {
  /** @type {Map<string, number>} */
  const ids = new Map();
  for (const [name, sig] of Object.entries(RUNTIME_SIGNATURES)) {
    ids.set(name, wasm.declareFunction(name, sig.params, sig.results));
  }
  const rt = (name) => {
    const id = ids.get(name);
    if (id === undefined) throw new Error(`wasm runtime: no helper '${name}'`);
    return id;
  };

  // ------------------------------------------------------------- raw output
  if (cfg.wasiWrite !== undefined) {
    // Build a one-element iovec at IOVEC, call fd_write, and return the byte
    // count the runtime wrote. The runtime keeps the same i64 (fd, ptr, len)
    // signature either way, so printing code does not change.
    const c = new Code(3);
    c.i32Const(IOVEC).localGet(1).i32WrapI64().i32Store();
    c.i32Const(IOVEC + 4).localGet(2).i32WrapI64().i32Store();
    c.localGet(0).i32WrapI64();
    c.i32Const(IOVEC);
    c.i32Const(1);
    c.i32Const(NWRITTEN);
    c.call(cfg.wasiWrite).drop();
    c.i32Const(NWRITTEN).i32Load().i64ExtendI32S().endOp();
    wasm.defineFunction(rt('__write'), c);
  } else {
    const c = new Code(3);
    c.localGet(0).i32WrapI64();
    c.localGet(1).i32WrapI64();
    c.localGet(2).i32WrapI64();
    c.call(cfg.writeImport).i64ExtendI32S().endOp();
    wasm.defineFunction(rt('__write'), c);
  }
  {
    const c = new Code(1);
    const exit = cfg.wasiExit !== undefined ? cfg.wasiExit : cfg.exitImport;
    if (exit === undefined) throw new Error('wasm runtime: no exit import');
    c.localGet(0).i32WrapI64().call(exit).unreachable().endOp();
    wasm.defineFunction(rt('__exit'), c);
  }
  {
    const c = new Code(0);
    c.unreachable().endOp();
    wasm.defineFunction(rt('__abort'), c);
  }

  // --------------------------------------------------------------- memory
  {
    const c = new Code(3);
    c.localGet(0).i32WrapI64();
    c.localGet(1).i32WrapI64();
    c.localGet(2).i32WrapI64();
    c.memoryCopy();
    c.localGet(0).endOp();
    wasm.defineFunction(rt('__memcpy'), c);
  }
  {
    const c = new Code(3);
    c.localGet(0).i32WrapI64();
    c.localGet(1).i32WrapI64();
    c.localGet(2).i32WrapI64();
    c.memoryFill();
    c.localGet(0).endOp();
    wasm.defineFunction(rt('__memset'), c);
  }
  {
    const c = new Code(1);
    const p = c.local('i32');
    const n = c.local('i64');
    c.localGet(0).i32WrapI64().localSet(p);
    c.i64Const(0).localSet(n);
    c.block();
    c.loop();
    c.localGet(p).i32Load8U().i32Eqz().brIf(1);
    c.localGet(p).i32Const(1).i32Add().localSet(p);
    c.localGet(n).i64Const(1).bin('add').localSet(n);
    c.br(0);
    c.endOp();
    c.endOp();
    c.localGet(n).endOp();
    wasm.defineFunction(rt('__strlen'), c);
  }
  {
    const c = new Code(2);
    const p = c.local('i32');
    const q = c.local('i32');
    const a = c.local('i32');
    const b = c.local('i32');
    c.localGet(0).i32WrapI64().localSet(p);
    c.localGet(1).i32WrapI64().localSet(q);
    c.block();
    c.loop();
    c.localGet(p).i32Load8U().localSet(a);
    c.localGet(q).i32Load8U().localSet(b);
    c.localGet(a).localGet(b).i32Ne().ifOp();
    c.localGet(a).localGet(b).i32Sub().i64ExtendI32S().returnOp();
    c.endOp();
    c.localGet(a).i32Eqz().ifOp();
    c.i64Const(0).returnOp();
    c.endOp();
    c.localGet(p).i32Const(1).i32Add().localSet(p);
    c.localGet(q).i32Const(1).i32Add().localSet(q);
    c.br(0);
    c.endOp();
    c.endOp();
    c.i64Const(0).endOp();
    wasm.defineFunction(rt('__strcmp'), c);
  }

  // -------------------------------------------------------- libc string ops
  {
    const c = new Code(3);
    c.localGet(0).i32WrapI64();
    c.localGet(1).i32WrapI64();
    c.localGet(2).i32WrapI64();
    c.memoryCopy();
    c.localGet(0).endOp();
    wasm.defineFunction(rt('__memmove'), c);
  }
  {
    const c = new Code(3);
    const p = c.local('i32');
    const q = c.local('i32');
    const rem = c.local('i64');
    const x = c.local('i64');
    const y = c.local('i64');
    c.localGet(0).i32WrapI64().localSet(p);
    c.localGet(1).i32WrapI64().localSet(q);
    c.localGet(2).localSet(rem);
    c.block();
    c.loop();
    c.localGet(rem).i64Eqz().brIf(1);
    c.localGet(p).i32Load8U().i64ExtendI32U().localSet(x);
    c.localGet(q).i32Load8U().i64ExtendI32U().localSet(y);
    c.localGet(x).localGet(y).cmp('i64.ne').ifOp();
    c.localGet(x).localGet(y).bin('i64.sub').returnOp();
    c.endOp();
    c.localGet(p).i32Const(1).i32Add().localSet(p);
    c.localGet(q).i32Const(1).i32Add().localSet(q);
    c.localGet(rem).i64Const(1).bin('sub').localSet(rem);
    c.br(0);
    c.endOp();
    c.endOp();
    c.i64Const(0).endOp();
    wasm.defineFunction(rt('__memcmp'), c);
  }
  {
    const c = new Code(2);
    const p = c.local('i32');
    const q = c.local('i32');
    const ch = c.local('i64');
    c.localGet(0).i32WrapI64().localSet(p);
    c.localGet(1).i32WrapI64().localSet(q);
    c.block();
    c.loop();
    c.localGet(q).i32Load8U().i64ExtendI32U().localSet(ch);
    c.localGet(p).localGet(ch).i32WrapI64().i32Store8();
    c.localGet(ch).i64Eqz().brIf(1);
    c.localGet(p).i32Const(1).i32Add().localSet(p);
    c.localGet(q).i32Const(1).i32Add().localSet(q);
    c.br(0);
    c.endOp();
    c.endOp();
    c.localGet(0).endOp();
    wasm.defineFunction(rt('__strcpy'), c);
  }
  {
    const c = new Code(3);
    const p = c.local('i32');
    const q = c.local('i32');
    const rem = c.local('i64');
    const ch = c.local('i64');
    c.localGet(0).i32WrapI64().localSet(p);
    c.localGet(1).i32WrapI64().localSet(q);
    c.localGet(2).localSet(rem);
    c.block();
    c.loop();
    c.localGet(rem).i64Eqz().brIf(1);
    c.localGet(q).i32Load8U().i64ExtendI32U().localSet(ch);
    c.localGet(p).localGet(ch).i32WrapI64().i32Store8();
    c.localGet(p).i32Const(1).i32Add().localSet(p);
    c.localGet(q).i32Const(1).i32Add().localSet(q);
    c.localGet(rem).i64Const(1).bin('sub').localSet(rem);
    c.localGet(ch).i64Eqz().ifOp();
    // Zero-pad the remainder when the source is shorter than n.
    c.block();
    c.loop();
    c.localGet(rem).i64Eqz().brIf(1);
    c.localGet(p).i32Const(0).i32Store8();
    c.localGet(p).i32Const(1).i32Add().localSet(p);
    c.localGet(rem).i64Const(1).bin('sub').localSet(rem);
    c.br(0);
    c.endOp();
    c.endOp();
    c.br(1);
    c.endOp();
    c.br(0);
    c.endOp();
    c.endOp();
    c.localGet(0).endOp();
    wasm.defineFunction(rt('__strncpy'), c);
  }
  {
    // Cursor append: writes src at dst and returns the new NUL position.
    const c = new Code(2);
    const p = c.local('i32');
    const q = c.local('i32');
    const ch = c.local('i64');
    c.localGet(0).i32WrapI64().localSet(p);
    c.localGet(1).i32WrapI64().localSet(q);
    c.block();
    c.loop();
    c.localGet(q).i32Load8U().i64ExtendI32U().localSet(ch);
    c.localGet(p).localGet(ch).i32WrapI64().i32Store8();
    c.localGet(ch).i64Eqz().brIf(1);
    c.localGet(p).i32Const(1).i32Add().localSet(p);
    c.localGet(q).i32Const(1).i32Add().localSet(q);
    c.br(0);
    c.endOp();
    c.endOp();
    c.localGet(p).i64ExtendI32U().endOp();
    wasm.defineFunction(rt('__strcat'), c);
  }
  {
    const c = new Code(2);
    const p = c.local('i32');
    const q = c.local('i32');
    const ch = c.local('i64');
    c.localGet(0).i32WrapI64().localSet(p);
    c.block();
    c.loop();
    c.localGet(p).i32Load8U().i64ExtendI32U().localSet(ch);
    c.localGet(ch).i64Eqz().brIf(1);
    c.localGet(p).i32Const(1).i32Add().localSet(p);
    c.br(0);
    c.endOp();
    c.endOp();
    c.localGet(1).i32WrapI64().localSet(q);
    c.block();
    c.loop();
    c.localGet(q).i32Load8U().i64ExtendI32U().localSet(ch);
    c.localGet(p).localGet(ch).i32WrapI64().i32Store8();
    c.localGet(ch).i64Eqz().brIf(1);
    c.localGet(p).i32Const(1).i32Add().localSet(p);
    c.localGet(q).i32Const(1).i32Add().localSet(q);
    c.br(0);
    c.endOp();
    c.endOp();
    c.localGet(0).endOp();
    wasm.defineFunction(rt('__strcat_c'), c);
  }
  {
    const c = new Code(3);
    const p = c.local('i32');
    const q = c.local('i32');
    const rem = c.local('i64');
    const ch = c.local('i64');
    c.localGet(0).i32WrapI64().localSet(p);
    c.block();
    c.loop();
    c.localGet(p).i32Load8U().i64ExtendI32U().localSet(ch);
    c.localGet(ch).i64Eqz().brIf(1);
    c.localGet(p).i32Const(1).i32Add().localSet(p);
    c.br(0);
    c.endOp();
    c.endOp();
    c.localGet(1).i32WrapI64().localSet(q);
    c.localGet(2).localSet(rem);
    c.block();
    c.loop();
    c.localGet(rem).i64Eqz().brIf(1);
    c.localGet(q).i32Load8U().i64ExtendI32U().localSet(ch);
    c.localGet(ch).i64Eqz().brIf(1);
    c.localGet(p).localGet(ch).i32WrapI64().i32Store8();
    c.localGet(p).i32Const(1).i32Add().localSet(p);
    c.localGet(q).i32Const(1).i32Add().localSet(q);
    c.localGet(rem).i64Const(1).bin('sub').localSet(rem);
    c.br(0);
    c.endOp();
    c.endOp();
    c.localGet(p).i32Const(0).i32Store8();
    c.localGet(0).endOp();
    wasm.defineFunction(rt('__strncat'), c);
  }
  {
    const c = new Code(3);
    const p = c.local('i32');
    const q = c.local('i32');
    const rem = c.local('i64');
    const x = c.local('i64');
    const y = c.local('i64');
    c.localGet(0).i32WrapI64().localSet(p);
    c.localGet(1).i32WrapI64().localSet(q);
    c.localGet(2).localSet(rem);
    c.block();
    c.loop();
    c.localGet(rem).i64Eqz().brIf(1);
    c.localGet(p).i32Load8U().i64ExtendI32U().localSet(x);
    c.localGet(q).i32Load8U().i64ExtendI32U().localSet(y);
    c.localGet(x).localGet(y).cmp('i64.ne').ifOp();
    c.localGet(x).localGet(y).bin('i64.sub').returnOp();
    c.endOp();
    c.localGet(x).i64Eqz().brIf(1);
    c.localGet(p).i32Const(1).i32Add().localSet(p);
    c.localGet(q).i32Const(1).i32Add().localSet(q);
    c.localGet(rem).i64Const(1).bin('sub').localSet(rem);
    c.br(0);
    c.endOp();
    c.endOp();
    c.i64Const(0).endOp();
    wasm.defineFunction(rt('__strncmp'), c);
  }
  {
    const c = new Code(2);
    const p = c.local('i32');
    const ch = c.local('i64');
    c.localGet(0).i32WrapI64().localSet(p);
    c.block();
    c.loop();
    c.localGet(p).i32Load8U().i64ExtendI32U().localSet(ch);
    c.localGet(ch).localGet(1).cmp('i64.eq').ifOp();
    c.localGet(p).i64ExtendI32U().returnOp();
    c.endOp();
    c.localGet(ch).i64Eqz().brIf(1);
    c.localGet(p).i32Const(1).i32Add().localSet(p);
    c.br(0);
    c.endOp();
    c.endOp();
    c.i64Const(0).endOp();
    wasm.defineFunction(rt('__strchr'), c);
  }
  {
    const c = new Code(2);
    const p = c.local('i32');
    const last = c.local('i64');
    const ch = c.local('i64');
    c.localGet(0).i32WrapI64().localSet(p);
    c.i64Const(0).localSet(last);
    c.block();
    c.loop();
    c.localGet(p).i32Load8U().i64ExtendI32U().localSet(ch);
    c.localGet(ch).localGet(1).cmp('i64.eq').ifOp();
    c.localGet(p).i64ExtendI32U().localSet(last);
    c.endOp();
    c.localGet(ch).i64Eqz().brIf(1);
    c.localGet(p).i32Const(1).i32Add().localSet(p);
    c.br(0);
    c.endOp();
    c.endOp();
    c.localGet(last).endOp();
    wasm.defineFunction(rt('__strrchr'), c);
  }
  {
    const c = new Code(2);
    const h = c.local('i32');
    const cand = c.local('i32');
    const nc = c.local('i32');
    const nch = c.local('i64');
    c.localGet(0).i32WrapI64().localSet(h);
    // Empty needle matches at the haystack.
    c.localGet(1).i32WrapI64().i32Load8U().i64ExtendI32U().localSet(nch);
    c.localGet(nch).i64Eqz().ifOp();
    c.localGet(h).i64ExtendI32U().returnOp();
    c.endOp();
    c.block();
    c.loop();
    c.localGet(h).i32Load8U().i64ExtendI32U().localSet(nch);
    c.localGet(nch).i64Eqz().brIf(1);
    c.localGet(h).localSet(cand);
    c.localGet(1).i32WrapI64().localSet(nc);
    c.block();
    c.loop();
    c.localGet(nc).i32Load8U().i64ExtendI32U().localSet(nch);
    c.localGet(nch).i64Eqz().brIf(1);
    c.localGet(cand).i32Load8U().i64ExtendI32U()
      .localGet(nch).cmp('i64.ne').brIf(1);
    c.localGet(cand).i32Const(1).i32Add().localSet(cand);
    c.localGet(nc).i32Const(1).i32Add().localSet(nc);
    c.br(0);
    c.endOp();
    c.endOp();
    // If the inner loop ended on a match, the candidate is at h.
    c.localGet(nc).i32Load8U().i64ExtendI32U().i64Eqz().ifOp();
    c.localGet(h).i64ExtendI32U().returnOp();
    c.endOp();
    c.localGet(h).i32Const(1).i32Add().localSet(h);
    c.br(0);
    c.endOp();
    c.endOp();
    c.i64Const(0).endOp();
    wasm.defineFunction(rt('__strstr'), c);
  }
  {
    const c = new Code(1);
    const len = c.local('i64');
    const p = c.local('i64');
    c.localGet(0).call(rt('__strlen')).i64Const(1).bin('add').localSet(len);
    c.localGet(len).call(rt('__malloc')).localSet(p);
    c.localGet(p).localGet(0).call(rt('__strcpy')).drop();
    c.localGet(p).endOp();
    wasm.defineFunction(rt('__strdup'), c);
  }
  {
    const c = new Code(3);
    const p = c.local('i32');
    const rem = c.local('i64');
    const ch = c.local('i64');
    c.localGet(0).i32WrapI64().localSet(p);
    c.localGet(2).localSet(rem);
    c.block();
    c.loop();
    c.localGet(rem).i64Eqz().brIf(1);
    c.localGet(p).i32Load8U().i64ExtendI32U().localSet(ch);
    c.localGet(ch).localGet(1).cmp('i64.eq').ifOp();
    c.localGet(p).i64ExtendI32U().returnOp();
    c.endOp();
    c.localGet(p).i32Const(1).i32Add().localSet(p);
    c.localGet(rem).i64Const(1).bin('sub').localSet(rem);
    c.br(0);
    c.endOp();
    c.endOp();
    c.i64Const(0).endOp();
    wasm.defineFunction(rt('__memchr'), c);
  }

  // ------------------------------------------------------- libc conversions
  {
    const c = new Code(1);
    c.localGet(0).i64Const(0).i64Const(10).call(rt('__strtol')).endOp();
    wasm.defineFunction(rt('__atoi'), c);
  }
  {
    const c = new Code(1);
    c.localGet(0).i64Const(0).i64Const(10).call(rt('__strtol')).endOp();
    wasm.defineFunction(rt('__atol'), c);
  }
  {
    // __strtol(s, endptr, base): the same whitespace/sign/base/digit rules as
    // the native runtime; endptr receives the post-digit cursor.
    const c = new Code(3);
    const p = c.local('i32');
    const base = c.local('i64');
    const neg = c.local('i64');
    const acc = c.local('i64');
    const ch = c.local('i64');
    const digit = c.local('i64');
    c.localGet(0).i32WrapI64().localSet(p);
    c.localGet(2).localSet(base);
    c.i64Const(0).localSet(neg);
    c.i64Const(0).localSet(acc);

    // Skip leading whitespace (and stop at NUL).
    c.block();
    c.loop();
    c.localGet(p).i32Load8U().i64ExtendI32U().localSet(ch);
    c.localGet(ch).i64Const(32).cmp('i64.gt_u').brIf(1);
    c.localGet(ch).i64Eqz().brIf(1);
    c.localGet(p).i32Const(1).i32Add().localSet(p);
    c.br(0);
    c.endOp();
    c.endOp();

    // Sign.
    c.localGet(p).i32Load8U().i64ExtendI32U().localSet(ch);
    c.localGet(ch).i64Const(45).cmp('i64.eq').ifOp();
    c.i64Const(1).localSet(neg);
    c.localGet(p).i32Const(1).i32Add().localSet(p);
    c.elseOp();
    c.localGet(ch).i64Const(43).cmp('i64.eq').ifOp();
    c.localGet(p).i32Const(1).i32Add().localSet(p);
    c.endOp();
    c.endOp();

    // Base selection.
    c.localGet(base).i64Eqz().ifOp();
    c.localGet(p).i32Load8U().i64ExtendI32U().i64Const(48).cmp('i64.eq').ifOp();
    c.localGet(p).i32Const(1).i32Add().i32Load8U().i64ExtendI32U().localSet(ch);
    c.localGet(ch).i64Const(120).cmp('i64.eq');
    c.localGet(ch).i64Const(88).cmp('i64.eq');
    c.i32Or().ifOp();
    c.i64Const(16).localSet(base);
    c.localGet(p).i32Const(2).i32Add().localSet(p);
    c.elseOp();
    c.i64Const(8).localSet(base);
    c.endOp();
    c.elseOp();
    c.i64Const(10).localSet(base);
    c.endOp();
    c.elseOp();
    c.localGet(base).i64Const(16).cmp('i64.eq').ifOp();
    c.localGet(p).i32Load8U().i64ExtendI32U().i64Const(48).cmp('i64.eq').ifOp();
    c.localGet(p).i32Const(1).i32Add().i32Load8U().i64ExtendI32U().localSet(ch);
    c.localGet(ch).i64Const(120).cmp('i64.eq');
    c.localGet(ch).i64Const(88).cmp('i64.eq');
    c.i32Or().ifOp();
    c.localGet(p).i32Const(2).i32Add().localSet(p);
    c.endOp();
    c.endOp();
    c.endOp();
    c.endOp();

    // Digits.
    c.block();
    c.loop();
    c.localGet(p).i32Load8U().i64ExtendI32U().localSet(ch);
    c.localGet(ch).i64Eqz().brIf(1);
    c.i64Const(99).localSet(digit);
    c.localGet(ch).i64Const(48).cmp('i64.ge_u');
    c.localGet(ch).i64Const(57).cmp('i64.le_u');
    c.i32And().ifOp();
    c.localGet(ch).i64Const(48).bin('sub').localSet(digit);
    c.elseOp();
    c.localGet(ch).i64Const(97).cmp('i64.ge_u');
    c.localGet(ch).i64Const(122).cmp('i64.le_u');
    c.i32And().ifOp();
    c.localGet(ch).i64Const(87).bin('sub').localSet(digit);
    c.elseOp();
    c.localGet(ch).i64Const(65).cmp('i64.ge_u');
    c.localGet(ch).i64Const(90).cmp('i64.le_u');
    c.i32And().ifOp();
    c.localGet(ch).i64Const(55).bin('sub').localSet(digit);
    c.endOp();
    c.endOp();
    c.endOp();
    c.localGet(digit).localGet(base).cmp('i64.ge_u').brIf(1);
    c.localGet(acc).localGet(base).bin('mul')
      .localGet(digit).bin('add').localSet(acc);
    c.localGet(p).i32Const(1).i32Add().localSet(p);
    c.br(0);
    c.endOp();
    c.endOp();

    c.localGet(1).i64Eqz().i32Eqz().ifOp();
    c.localGet(1).i32WrapI64();
    c.localGet(p).i64ExtendI32U();
    c.i64Store();
    c.endOp();
    c.localGet(neg).i64Eqz().i32Eqz().ifOp();
    c.i64Const(0).localGet(acc).bin('sub').localSet(acc);
    c.endOp();
    c.localGet(acc).endOp();
    wasm.defineFunction(rt('__strtol'), c);
  }
  {
    const c = new Code(1);
    c.localGet(0).i64Const(0).cmp('i64.lt_s').ifOp();
    c.i64Const(0).localGet(0).bin('sub').returnOp();
    c.endOp();
    c.localGet(0).endOp();
    wasm.defineFunction(rt('__abs'), c);
  }
  {
    const c = new Code(1);
    c.localGet(0).i64Const(0).cmp('i64.lt_s').ifOp();
    c.i64Const(0).localGet(0).bin('sub').returnOp();
    c.endOp();
    c.localGet(0).endOp();
    wasm.defineFunction(rt('__labs'), c);
  }

  // -------------------------------------------------------------- printing
  {
    const c = new Code(1);
    c.i32Const(CHAR_BUF).localGet(0).i32WrapI64().i32Store8();
    c.i64Const(1).i64Const(CHAR_BUF).i64Const(1)
      .call(rt('__write')).drop();
    c.endOp();
    wasm.defineFunction(rt('__print_char'), c);
  }
  {
    const c = new Code(1);
    const len = c.local('i64');
    c.localGet(0).call(rt('__strlen')).localSet(len);
    c.i64Const(1);
    c.localGet(0);
    c.localGet(len);
    c.call(rt('__write')).drop();
    c.endOp();
    wasm.defineFunction(rt('__print_str'), c);
  }
  {
    // __print_radix(value, base, width, pad, upper)
    const c = new Code(5);
    const v = c.local('i64');
    const p = c.local('i32');
    const len = c.local('i64');
    const digit = c.local('i64');
    const ch = c.local('i64');
    c.localGet(0).localSet(v);
    c.i32Const(NUM_BUF + 128).localSet(p);
    c.i64Const(0).localSet(len);

    c.localGet(v).i64Eqz().ifOp();
    c.localGet(p).i32Const(1).i32Sub().localSet(p);
    c.localGet(p).i32Const(48).i32Store8();
    c.i64Const(1).localSet(len);
    c.elseOp();

    c.block();
    c.loop();
    c.localGet(v).localGet(1).bin('rem_u').localSet(digit);
    c.localGet(p).i32Const(1).i32Sub().localSet(p);
    c.localGet(digit).i64Const(10).cmp('i64.lt_u').ifOp('i64');
    c.localGet(digit).i64Const(48).bin('add');
    c.elseOp();
    c.localGet(4).i64Eqz().ifOp('i64');
    c.i64Const(87); // 'a' - 10
    c.elseOp();
    c.i64Const(55); // 'A' - 10
    c.endOp();
    c.localGet(digit).bin('add');
    c.endOp();
    c.localSet(ch);
    c.localGet(p).localGet(ch).i32WrapI64().i32Store8();
    c.localGet(len).i64Const(1).bin('add').localSet(len);
    c.localGet(v).localGet(1).bin('div_u').localSet(v);
    c.localGet(v).i64Eqz().brIf(1);
    c.br(0);
    c.endOp();
    c.endOp();
    c.endOp(); // zero/non-zero if

    // Left padding, if width > len.
    c.localGet(2).localGet(len).cmp('i64.gt_u').ifOp();
    c.block();
    c.loop();
    c.localGet(2).localGet(len).cmp('i64.le_u').brIf(1);
    c.localGet(p).i32Const(1).i32Sub().localSet(p);
    c.localGet(p).localGet(3).i32WrapI64().i32Store8();
    c.localGet(len).i64Const(1).bin('add').localSet(len);
    c.br(0);
    c.endOp();
    c.endOp();
    c.endOp();

    c.i64Const(1);
    c.localGet(p).i64ExtendI32U();
    c.localGet(len);
    c.call(rt('__write')).drop();
    c.endOp();
    wasm.defineFunction(rt('__print_radix'), c);
  }
  {
    const c = new Code(3);
    const mag = c.local('i64');
    c.localGet(0).localSet(mag);
    c.localGet(0).i64Const(0).cmp('i64.lt_s').ifOp();
    c.i64Const(45).call(rt('__print_char'));
    c.i64Const(0).localGet(0).bin('sub').localSet(mag);
    c.localGet(1).i64Const(0).cmp('i64.gt_s').ifOp('i64');
    c.localGet(1).i64Const(1).bin('sub');
    c.elseOp();
    c.i64Const(0);
    c.endOp();
    c.localSet(1);
    c.endOp();
    c.localGet(mag);
    c.i64Const(10);
    c.localGet(1);
    c.localGet(2);
    c.i64Const(0);
    c.call(rt('__print_radix'));
    c.endOp();
    wasm.defineFunction(rt('__print_int'), c);
  }
  {
    const c = new Code(3);
    c.localGet(0).i64Const(10).localGet(1).localGet(2)
      .i64Const(0).call(rt('__print_radix')).endOp();
    wasm.defineFunction(rt('__print_uint'), c);
  }
  {
    const c = new Code(3);
    c.localGet(0).i64Const(16).localGet(1).localGet(2)
      .i64Const(0).call(rt('__print_radix')).endOp();
    wasm.defineFunction(rt('__print_hex'), c);
  }
  {
    const c = new Code(3);
    c.localGet(0).i64Const(16).localGet(1).localGet(2)
      .i64Const(1).call(rt('__print_radix')).endOp();
    wasm.defineFunction(rt('__print_HEX'), c);
  }
  {
    const c = new Code(3);
    c.localGet(0).i64Const(8).localGet(1).localGet(2)
      .i64Const(0).call(rt('__print_radix')).endOp();
    wasm.defineFunction(rt('__print_oct'), c);
  }
  {
    const c = new Code(1);
    c.i64Const(48).call(rt('__print_char'));
    c.i64Const(120).call(rt('__print_char'));
    c.localGet(0).i64Const(16).i64Const(0).i64Const(32).i64Const(0)
      .call(rt('__print_radix')).endOp();
    wasm.defineFunction(rt('__print_ptr'), c);
  }
  {
    // __print_float(value, precision)
    //
    // Formats by scaling the absolute value with 10^precision and truncating,
    // matching the native runtime exactly (this is why 3.14159 prints as
    // 3.141590). Precision is clamped to 0..17.
    const c = new Code(2);
    const ip = c.local('i64');
    const pow = c.local('i64');
    const digits = c.local('i64');
    const i = c.local('i64');
    const digit = c.local('i64');

    // Sign.
    c.localGet(0).f64Const(0).cmp('f64.lt').ifOp();
    c.i64Const(45).call(rt('__print_char'));
    c.localGet(0).f64Neg().localSet(0);
    c.endOp();

    // Clamp precision.
    c.localGet(1).i64Const(0).cmp('i64.lt_s').ifOp();
    c.i64Const(0).localSet(1);
    c.endOp();
    c.localGet(1).i64Const(17).cmp('i64.gt_s').ifOp();
    c.i64Const(17).localSet(1);
    c.endOp();

    // pow = 10^precision.
    c.i64Const(1).localSet(pow);
    c.i64Const(0).localSet(i);
    c.block();
    c.loop();
    c.localGet(i).localGet(1).cmp('i64.ge_s').brIf(1);
    c.localGet(pow).i64Const(10).bin('mul').localSet(pow);
    c.localGet(i).i64Const(1).bin('add').localSet(i);
    c.br(0);
    c.endOp();
    c.endOp();

    // value * 10^precision, truncated toward zero (value is already abs).
    c.localGet(0).localGet(pow).f64ConvertI64S().bin('f64.mul')
      .i64TruncF64S().localSet(ip);
    c.localGet(ip).localGet(pow).bin('rem_u').localSet(digits);
    c.localGet(ip).localGet(pow).bin('div_u').localSet(ip);

    c.localGet(ip).i64Const(0).i64Const(0).call(rt('__print_uint'));

    // Fractional digits; precision 0 has no decimal point.
    c.localGet(1).i64Eqz().ifOp();
    c.elseOp();
    c.i64Const(46).call(rt('__print_char'));
    c.localGet(pow).i64Const(10).bin('div_u').localSet(pow);
    c.i64Const(0).localSet(i);
    c.block();
    c.loop();
    c.localGet(i).localGet(1).cmp('i64.ge_s').brIf(1);
    c.localGet(digits).localGet(pow).bin('div_u')
      .i64Const(10).bin('rem_u').localSet(digit);
    c.localGet(digit).i64Const(48).bin('add').call(rt('__print_char'));
    c.localGet(pow).i64Const(10).bin('div_u').localSet(pow);
    c.localGet(i).i64Const(1).bin('add').localSet(i);
    c.br(0);
    c.endOp();
    c.endOp();
    c.endOp(); // precision == 0
    c.endOp();
    wasm.defineFunction(rt('__print_float'), c);
  }

  // ------------------------------------------------------------ allocation
  {
    // Bump allocator. Each block carries an 8-byte size header so `realloc`
    // can discover the old length, matching the native runtime.
    const c = new Code(1);
    const p = c.local('i32');
    const end = c.local('i32');
    c.localGet(0).i64Const(1).cmp('i64.lt_s').ifOp('i64');
    c.i64Const(1);
    c.elseOp();
    c.localGet(0);
    c.endOp();
    c.localSet(0);
    c.globalGet(cfg.heapGlobal).localSet(p);
    c.localGet(p).localGet(0).i32WrapI64().i32Add()
      .i32Const(15).i32Add().i32Const(-8).i32And().localSet(end);
    c.localGet(end).globalGet(cfg.heapEndGlobal).i32GtU().ifOp();
    c.call(rt('__abort'));
    c.endOp();
    c.localGet(end).globalSet(cfg.heapGlobal);
    c.localGet(p).localGet(0).i64Store();
    c.localGet(p).i32Const(8).i32Add().i64ExtendI32U().endOp();
    wasm.defineFunction(rt('__malloc'), c);
  }
  {
    const c = new Code(2);
    c.localGet(0).localGet(1).bin('mul').call(rt('__malloc')).endOp();
    wasm.defineFunction(rt('__calloc'), c);
  }
  {
    const c = new Code(2);
    const op = c.local('i32');
    const np = c.local('i64');
    const old = c.local('i64');
    const n = c.local('i64');
    c.localGet(0).i64Eqz().ifOp();
    c.localGet(1).call(rt('__malloc')).returnOp();
    c.endOp();
    c.localGet(0).i32WrapI64().localSet(op);
    c.localGet(op).i32Const(8).i32Sub().i64Load().localSet(old);
    c.localGet(1).call(rt('__malloc')).localSet(np);
    c.localGet(old).localSet(n);
    c.localGet(n).localGet(1).cmp('i64.gt_u').ifOp();
    c.localGet(1).localSet(n);
    c.endOp();
    c.localGet(n).i64Eqz().i32Eqz().ifOp();
    c.localGet(np).localGet(0).localGet(n).call(rt('__memcpy')).drop();
    c.endOp();
    c.localGet(np).endOp();
    wasm.defineFunction(rt('__realloc'), c);
  }
  {
    const c = new Code(1);
    c.endOp();
    wasm.defineFunction(rt('__free'), c);
  }

  return ids;
}
