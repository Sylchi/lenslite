/**
 * MIR -> WebAssembly code generator.
 *
 * The design is intentionally conservative. MIR values live in 8-byte slots in
 * a grow-up shadow stack, so every instruction can be translated with the
 * operand stack and a small set of locals. Basic blocks are dispatched through
 * a br_table loop: MIR has an arbitrary CFG, while wasm control flow is
 * structured, and a dispatcher keeps irreducible graphs correct without a
 * relooper.
 *
 * Pointers are 64-bit MIR values holding zero-extended 32-bit wasm addresses.
 * The type layout is left unchanged (8-byte pointer fields), which keeps every
 * struct offset and GEP stride identical to the native backends.
 */

import { parseArenaBytes } from '../lang/cppcodegen.js';
import { lowerProgram } from '../mir/lower.js';
import { verifyModule } from '../mir/verify.js';
import { MirCodegenError, parsePrintfConversion } from '../mir/codegen.js';
import { findEntry } from '../mir/emit.js';
import {
  typeWidth, typeAlign, isFloat, isAggregate, isVoid, typeName, isUnsigned,
} from '../mir/types.js';
import { globalByteValue } from '../mir/initdata.js';
import { instructionProduces } from '../mir/ir.js';
import { WasmModule } from './module.js';
import { Code } from './encode.js';
import { installRuntime, RUNTIME_SIGNATURES } from './runtime.js';

const PAGE = 65536;
const DATA_BASE = 1024;
const STACK_SIZE = 1 << 20;
const DEFAULT_HEAP = 1 << 20;
const PRINT_INT_HELPERS = new Set([
  '__print_int', '__print_uint', '__print_hex', '__print_HEX', '__print_oct',
]);
const PRINT_STRING_HELPERS = new Set([
  '__print_char', '__print_str', '__print_ptr',
]);
const SPECIAL_PRINTS = new Set([
  '__println', '__println_int', '__println_str', '__println_float',
  '__puts', '__putchar', '__printf',
]);

/** @param {number} n @param {number} a */
function alignUp(n, a) {
  return a <= 1 ? n : Math.ceil(n / a) * a;
}

/**
 * Very small data-segment layout builder, mirroring the native back end.
 */
class DataLayout {
  constructor() {
    this.size = 0;
    /** @type {Map<string, number>} */
    this.offsets = new Map();
  }

  /** @param {number} n @param {number} [a] */
  scratch(n, a = 8) {
    this.size = alignUp(this.size, a);
    const off = this.size;
    this.size += n;
    return off;
  }

  /** @param {string} name @param {number} n @param {number} a */
  place(name, n, a) {
    this.size = alignUp(this.size, Math.max(1, a));
    const off = this.size;
    this.offsets.set(name, off);
    this.size += Math.max(1, n);
    return off;
  }

  /** @param {any} global */
  placeGlobal(global) {
    if (global.kind === 'bytes') {
      const n = Math.max(1, global.count ??
        (Buffer.byteLength(String(global.bytes || ''), 'utf8') + 1));
      return this.place(global.name, n, Math.max(1, global.align || 1));
    }
    const n = Math.max(1, typeWidth(global.type));
    const a = Math.max(1, typeAlign(global.type));
    return this.place(global.name, n, a);
  }
}

/**
 * Compile one lowered program into a wasm module.
 *
 * @param {any} program
 * @param {{entryName?: string, progress?: boolean|Function, strict?: boolean, arena?: string, wasi?: boolean}} [opts]
 */
export function generate(program, opts = {}) {
  const report = typeof opts.progress === 'function' ? opts.progress
    : opts.progress ? (msg) => process.stderr.write(`  ${msg}\n`) : null;
  const t0 = Date.now();
  const wasi = !!opts.wasi;

  const module = lowerProgram(program, {
    name: program.name || 'module',
    target: {
      arch: 'wasm32', wordBits: 32, pointerBits: 32, endian: 'little',
    },
    strict: opts.strict,
  });
  const check = verifyModule(module);
  if (!check.ok) {
    throw new MirCodegenError(`verification failed:\n${check.errors.join('\n')}`);
  }

  const entry = findEntry(module, opts.entryName);
  const layout = buildLayout(module, opts.arena);
  const wasm = new WasmModule(module.name || 'module');

  /** @type {number|undefined} */
  let writeImport;
  /** @type {number|undefined} */
  let exitImport;
  /** @type {number|undefined} */
  let wasiWrite;
  /** @type {number|undefined} */
  let wasiExit;
  if (wasi) {
    wasiWrite = wasm.importFunction(
      'wasi_snapshot_preview1', 'fd_write',
      ['i32', 'i32', 'i32', 'i32'], ['i32']);
    wasiExit = wasm.importFunction(
      'wasi_snapshot_preview1', 'proc_exit', ['i32'], []);
  } else {
    writeImport = wasm.importFunction(
      'env', 'write', ['i32', 'i32', 'i32'], ['i32']);
    exitImport = wasm.importFunction('env', 'exit', ['i32'], []);
  }

  const spGlobal = wasm.addGlobal('__stack_pointer', 'i32', true, layout.stackBase);
  const heapGlobal = wasm.addGlobal('__heap_pointer', 'i32', true, layout.heapStart);
  const heapEndGlobal = wasm.addGlobal('__heap_end', 'i32', false, layout.heapEnd);

  /** @type {Map<string, number>} */
  const fnIndex = new Map();
  for (const fn of module.functions) {
    const sig = wasmSignature(fn);
    fnIndex.set(fn.name, wasm.declareFunction(fn.name, sig.params, sig.results));
  }

  const rt = installRuntime(wasm, {
    writeImport, exitImport, wasiWrite, wasiExit, heapGlobal, heapEndGlobal,
  });

  /** @type {Map<string, number>} */
  const tableIndex = new Map();
  for (let i = 0; i < module.functions.length; i++) {
    tableIndex.set(module.functions[i].name, i);
  }
  wasm.setElements(module.functions.map((fn) => fnIndex.get(fn.name)));
  wasm.addData(DATA_BASE, buildData(module, layout, DATA_BASE, tableIndex));
  wasm.setMemory(layout.pages);

  const cfg = {
    module, layout, wasm, fnIndex, rt, tableIndex,
    dataBase: DATA_BASE, spGlobal, heapGlobal, heapEndGlobal,
  };

  for (const fn of module.functions) {
    wasm.defineFunction(fnIndex.get(fn.name), genFunction(fn, cfg));
  }

  const start = wasm.declareFunction('_start', [], []);
  wasm.defineFunction(start, genStart(module, entry, cfg));
  wasm.exportMemory('memory', 0);
  wasm.exportFunction('_start', start);

  const bytes = wasm.encode();

  if (report) {
    report(`wasm codegen: ${module.functions.length} functions, ` +
      `${bytes.length} bytes in ${Date.now() - t0} ms`);
  }

  return {
    wasm: bytes,
    module,
    entryName: entry.name,
    functions: module.functions.map((f) => f.name),
    dataSize: layout.size,
    memoryPages: layout.pages,
    stackBase: layout.stackBase,
    heapStart: layout.heapStart,
    heapEnd: layout.heapEnd,
    wasi,
    stubbed: [],
    strings: (module.globals || []).filter(
      (g) => g.init && g.init.kind === 'bytes').length,
  };
}

/** @param {any} fn */
function wasmSignature(fn) {
  return {
    params: fn.params.map((p) => wasmParamType(p.type)),
    results: wasmResultTypes(fn.retType),
  };
}

/** @param {any} t */
function wasmParamType(t) {
  if (isFloat(t)) {
    if (t.kind !== 'f64') throw new MirCodegenError('f32 parameters are not supported yet');
    return 'f64';
  }
  return 'i64';
}

/** @param {any} t */
function wasmResultTypes(t) {
  if (isVoid(t)) return [];
  if (isAggregate(t)) return ['i32'];
  if (isFloat(t)) {
    if (t.kind !== 'f64') throw new MirCodegenError('f32 results are not supported yet');
    return ['f64'];
  }
  return ['i64'];
}

/** @param {any} g */
function isExternal(g) {
  return g.linkage === 'external';
}

/** @param {any} module @param {string|undefined} arena */
function buildLayout(module, arena) {
  const layout = new DataLayout();
  for (const g of module.globals || []) {
    if (!isExternal(g)) layout.placeGlobal(g);
  }
  const dataEnd = alignUp(DATA_BASE + layout.size, 16);
  const heapBytes = arena === undefined || arena === ''
    ? DEFAULT_HEAP : Math.max(0, parseArenaBytes(arena) | 0);
  const heapStart = dataEnd;
  const heapEnd = heapStart + heapBytes;
  const stackBase = alignUp(heapEnd, 16);
  const stackTop = stackBase + STACK_SIZE;
  return {
    offsets: layout.offsets,
    size: alignUp(layout.size, 8),
    dataEnd,
    heapStart,
    heapEnd,
    stackBase,
    stackTop,
    pages: Math.ceil(stackTop / PAGE),
  };
}

/**
 * Generate one MIR function body.
 * @param {any} fn @param {any} cfg
 */
function genFunction(fn, cfg) {
  const g = new FnGen(fn, cfg);
  return g.emit();
}

/** @param {any} module @param {any} entry @param {any} cfg */
function genStart(module, entry, cfg) {
  const c = new Code(0);
  const status = c.local('i32');
  if (module.init) {
    const idx = cfg.fnIndex.get(module.init);
    if (idx === undefined) throw new MirCodegenError(`missing module init '${module.init}'`);
    c.call(idx);
  }
  if (entry.params.length) {
    for (const p of entry.params) {
      if (isFloat(p.type)) c.f64Const(0);
      else c.i64Const(0);
    }
  }
  c.call(cfg.fnIndex.get(entry.name));
  if (isVoid(entry.retType)) {
    c.i32Const(0).localSet(status);
  } else if (isAggregate(entry.retType)) {
    c.localSet(status);
  } else if (isFloat(entry.retType)) {
    c.i32TruncF64S().localSet(status);
  } else {
    c.i32WrapI64().localSet(status);
  }
  c.localGet(status).i64ExtendI32U().call(cfg.rt.get('__exit'))
    .unreachable().endOp();
  return c;
}

/**
 * Emit one function: prologue, parameter spills, alloca pointers, dispatcher,
 * basic blocks and the trailing fallback.
 */
class FnGen {
  /** @param {any} fn @param {any} cfg */
  constructor(fn, cfg) {
    this.fn = fn;
    this.cfg = cfg;
    this.module = cfg.module;
    this.c = new Code(fn.params.length);
    this.pc = this.c.local('i32');
    this.fp = this.c.local('i32');
    this.tmpI32 = this.c.local('i32');
    this.tmpI64 = this.c.local('i64');
    this.tmpF64 = this.c.local('f64');
    /** @type {Map<string, number>} */
    this.slots = new Map();
    /** @type {Map<string, any>} */
    this.defs = new Map();
    /** @type {Map<string, any[]>} */
    this.phis = new Map();
    /** @type {Map<string, number>} */
    this.allocaOffsets = new Map();
    /** @type {Map<string, number>} */
    this.callRetOffsets = new Map();
    /** @type {Map<string, number>} */
    this.blockIndex = new Map();
    this.frame = 0;
  }

  emit() {
    const c = this.c;
    this.prepare();

    // Frame: grow up from the current shadow-stack pointer.
    c.globalGet(this.cfg.spGlobal).localSet(this.fp);
    c.localGet(this.fp).i32Const(this.frame).i32Add()
      .globalSet(this.cfg.spGlobal);

    // Spill parameters first; loading an alloca would otherwise clobber the
    // parameter locals only after they have been copied.
    this.fn.params.forEach((p, i) => {
      const off = this.slots.get(p.id);
      c.localGet(this.fp);
      c.localGet(i);
      if (isFloat(p.type)) {
        if (p.type.kind !== 'f64') throw new MirCodegenError('f32 parameters are not supported yet', this.fn);
        c.f64Store(off);
      } else {
        c.i64Store(off);
      }
    });

    // Materialise alloca pointers into their SSA slots.
    for (const [id, off] of this.allocaOffsets) {
      c.localGet(this.fp);
      c.localGet(this.fp);
      c.i32Const(off);
      c.i32Add();
      c.i64ExtendI32U();
      c.i64Store(this.slots.get(id));
    }

    const n = this.fn.blocks.length;
    if (!n) throw new MirCodegenError('function has no blocks', this.fn);
    c.i32Const(this.blockIndex.get(this.fn.entry) ?? 0).localSet(this.pc);

    // Dispatcher: one wasm block per MIR block, innermost first. A br_table on
    // $pc enters the chosen block; every body branches back to the loop.
    c.loop();
    c.block(); // invalid-pc guard
    for (let i = n - 1; i >= 0; i--) c.block();
    c.localGet(this.pc).brTable(
      Array.from({ length: n }, (_, i) => i), n);

    for (let i = 0; i < n; i++) {
      c.endOp(); // close block b_i
      this.emitBlock(this.fn.blocks[i], i, n);
    }
    c.endOp(); // invalid-pc block
    c.unreachable();
    c.endOp(); // dispatcher loop
    c.unreachable();
    c.endOp(); // function body
    return c;
  }

  prepare() {
    let cursor = 0;
    const n = this.fn.blocks.length;
    for (let i = 0; i < n; i++) this.blockIndex.set(this.fn.blocks[i].label, i);

    for (const b of this.fn.blocks) {
      for (const ins of b.instrs) {
        if (ins.op !== 'alloca') continue;
        const size = Math.max(8, typeWidth(ins.type));
        const a = Math.max(8, typeAlign(ins.type));
        const off = alignUp(cursor, a);
        cursor = off + size;
        this.allocaOffsets.set(ins.id, off);
      }
    }

    for (const b of this.fn.blocks) {
      for (const ins of b.instrs) {
        if (ins.op !== 'call' || !ins.id || !isAggregate(ins.retType)) continue;
        const size = Math.max(8, typeWidth(ins.retType));
        const a = Math.max(8, typeAlign(ins.retType));
        const off = alignUp(cursor, a);
        cursor = off + size;
        this.callRetOffsets.set(ins.id, off);
      }
    }

    const slotFor = (id) => {
      const off = alignUp(cursor, 8);
      cursor = off + 8;
      this.slots.set(id, off);
    };

    for (const p of this.fn.params) {
      this.defs.set(p.id, { op: 'param', type: p.type });
      slotFor(p.id);
    }
    for (const b of this.fn.blocks) {
      for (const ins of b.instrs) {
        if (ins.id) this.defs.set(ins.id, ins);
        if (ins.op === 'phi') {
          if (!this.phis.has(b.label)) this.phis.set(b.label, []);
          this.phis.get(b.label).push(ins);
        }
        if (ins.id && instructionProduces(ins.op)) slotFor(ins.id);
      }
    }
    this.frame = alignUp(cursor, 16);
  }

  /** @param {any} b @param {number} i @param {number} n */
  emitBlock(b, i, n) {
    for (const ins of b.instrs) {
      if (ins.op === 'phi' || ins.op === 'alloca') continue;
      this.emitInstruction(ins);
    }
    if (!b.term) {
      this.restoreSp();
      this.c.returnOp();
      return;
    }
    this.emitTerminator(b.term, b, i, n);
  }

  /** @param {any} term @param {any} block @param {number} i @param {number} n */
  emitTerminator(term, block, i, n) {
    const c = this.c;
    const dispatch = n - i;
    switch (term.op) {
      case 'br':
        this.emitEdgeCopies(block.label, term.target);
        this.setPc(term.target);
        c.br(dispatch);
        return;
      case 'condbr':
        this.loadValue(term.cond);
        c.i64Eqz().i32Eqz().ifOp();
        this.emitEdgeCopies(block.label, term.then);
        this.setPc(term.then);
        c.br(dispatch + 1);
        c.elseOp();
        this.emitEdgeCopies(block.label, term.else);
        this.setPc(term.else);
        c.br(dispatch + 1);
        c.endOp();
        return;
      case 'ret':
        if (term.value) {
          this.loadValue(term.value);
          if (isAggregate(this.fn.retType)) c.i32WrapI64();
        }
        this.restoreSp();
        c.returnOp();
        return;
      case 'unreachable':
        c.unreachable();
        return;
      default:
        throw new MirCodegenError(`unsupported terminator '${term.op}'`, this.fn);
    }
  }

  restoreSp() {
    this.c.localGet(this.fp).globalSet(this.cfg.spGlobal);
  }

  /** @param {string} label */
  setPc(label) {
    const idx = this.blockIndex.get(label);
    if (idx === undefined) {
      throw new MirCodegenError(`unknown block '${label}' in ${this.fn.name}`, this.fn);
    }
    this.c.i32Const(idx).localSet(this.pc);
  }

  /** @param {string} from @param {string} to */
  emitEdgeCopies(from, to) {
    const phis = this.phis.get(to);
    if (!phis) return;
    for (const phi of phis) {
      const inc = (phi.incoming || []).find((x) => x.block === from);
      if (!inc) continue;
      this.storeValue(phi.id, phi.type, () => this.loadValue(inc.value));
    }
  }

  /** @param {any} ins */
  emitInstruction(ins) {
    const c = this.c;
    switch (ins.op) {
      case 'const':
        this.storeValue(ins.id, ins.type, () => {
          if (isFloat(ins.type)) {
            if (ins.type.kind !== 'f64') {
              throw new MirCodegenError('f32 constants are not supported yet', this.fn);
            }
            c.f64Const(Number(ins.value));
          } else {
            c.i64Const(ins.value ?? 0);
          }
        });
        return;
      case 'load':
        if (isAggregate(ins.type)) {
          this.storeValue(ins.id, ins.type, () => this.loadValue(ins.ptr));
          return;
        }
        this.storeValue(ins.id, ins.type, () => {
          this.loadPtr(ins.ptr);
          this.emitLoadTyped(ins.type);
        });
        return;
      case 'store': {
        const vt = this.defsValueType(ins.value) || ins.type || null;
        if (vt && isAggregate(vt)) {
          this.copyAggregate(ins.ptr, ins.value, vt);
          return;
        }
        this.loadPtr(ins.ptr);
        this.loadValue(ins.value);
        this.emitStoreTyped(vt);
        return;
      }
      case 'gep':
        this.storeValue(ins.id, { kind: 'ptr', elem: ins.elemType }, () => {
          this.loadValue(ins.base);
          this.loadValue(ins.index);
          const stride = Math.max(1, typeWidth(ins.elemType));
          if (stride !== 1) {
            c.i64Const(stride);
            c.bin('i64.mul');
          }
          c.bin('i64.add');
        });
        return;
      case 'addr': {
        const off = this.cfg.layout.offsets.get(ins.global);
        if (off === undefined) {
          throw new MirCodegenError(
            `global '${ins.global}' has no storage (external or undefined)`, this.fn);
        }
        this.storeValue(ins.id, { kind: 'ptr', elem: ins.elemType }, () => {
          c.i64Const(this.cfg.dataBase + off);
        });
        return;
      }
      case 'funcaddr': {
        const idx = this.cfg.tableIndex.get(ins.func);
        if (idx === undefined) {
          throw new MirCodegenError(
            `function '${ins.func}' has no indirect-call entry`, this.fn);
        }
        this.storeValue(ins.id, ins.type, () => c.i64Const(idx));
        return;
      }
      case 'binop':
        this.emitBinop(ins);
        return;
      case 'unop':
        this.emitUnop(ins);
        return;
      case 'icmp':
        this.storeValue(ins.id, { kind: 'i1' }, () => {
          this.loadValue(ins.left);
          this.loadValue(ins.right);
          c.cmp(`i64.${icmpName(ins.pred)}`);
          c.i64ExtendI32U();
        });
        return;
      case 'fcmp':
        this.storeValue(ins.id, { kind: 'i1' }, () => {
          const lt = this.typeOf(ins.left);
          if (!isFloat(lt) || lt.kind !== 'f64') {
            throw new MirCodegenError('f32 comparisons are not supported yet', this.fn);
          }
          this.loadValue(ins.left);
          this.loadValue(ins.right);
          c.cmp(`f64.${fcmpName(ins.pred)}`);
          c.i64ExtendI32U();
        });
        return;
      case 'cast':
        this.storeValue(ins.id, ins.to, () => this.emitCast(ins));
        return;
      case 'call':
        this.emitCall(ins);
        return;
      case 'select':
        this.storeValue(ins.id, ins.type, () => {
          this.loadValue(ins.left);
          this.loadValue(ins.right);
          this.loadValue(ins.cond);
          c.i32WrapI64().select();
        });
        return;
      default:
        throw new MirCodegenError(`unsupported instruction '${ins.op}'`, this.fn);
    }
  }

  /** @param {any} ins */
  emitBinop(ins) {
    const c = this.c;
    if (isFloat(ins.type)) {
      if (ins.type.kind !== 'f64') {
        throw new MirCodegenError('f32 arithmetic is not supported yet', this.fn);
      }
      const op = { add: 'f64.add', sub: 'f64.sub', mul: 'f64.mul', div: 'f64.div' }[ins.binop];
      if (!op) throw new MirCodegenError(`unsupported float binop '${ins.binop}'`, this.fn);
      this.storeValue(ins.id, ins.type, () => {
        this.loadValue(ins.left);
        this.loadValue(ins.right);
        c.bin(op);
      });
      return;
    }
    const op = {
      add: 'i64.add', sub: 'i64.sub', mul: 'i64.mul',
      and: 'i64.and', or: 'i64.or', xor: 'i64.xor',
      shl: 'i64.shl', ashr: 'i64.shr_s', lshr: 'i64.shr_u',
      sdiv: 'i64.div_s', udiv: 'i64.div_u',
      srem: 'i64.rem_s', urem: 'i64.rem_u',
    }[ins.binop];
    if (!op) throw new MirCodegenError(`unsupported binop '${ins.binop}'`, this.fn);
    this.storeValue(ins.id, ins.type, () => {
      this.loadValue(ins.left);
      this.loadValue(ins.right);
      c.bin(op);
    });
  }

  /** @param {any} ins */
  emitUnop(ins) {
    const c = this.c;
    if (ins.unop === 'neg') {
      this.storeValue(ins.id, ins.type, () => {
        if (isFloat(ins.type)) {
          if (ins.type.kind !== 'f64') {
            throw new MirCodegenError('f32 negation is not supported yet', this.fn);
          }
          this.loadValue(ins.operand);
          c.f64Neg();
        } else {
          c.i64Const(0);
          this.loadValue(ins.operand);
          c.bin('i64.sub');
        }
      });
      return;
    }
    if (ins.unop === 'not') {
      this.storeValue(ins.id, ins.type, () => {
        this.loadValue(ins.operand);
        c.i64Const(ins.type.kind === 'i1' ? 1 : -1);
        c.bin('i64.xor');
      });
      return;
    }
    throw new MirCodegenError(`unsupported unop '${ins.unop}'`, this.fn);
  }

  /** @param {any} ins */
  emitCast(ins) {
    const c = this.c;
    const from = ins.from;
    const to = ins.to;
    switch (ins.cast) {
      case 'bitcast':
        if (isFloat(from) && !isFloat(to)) {
          this.loadValue(ins.value);
          c.i64ReinterpretF64();
        } else if (!isFloat(from) && isFloat(to)) {
          this.loadValue(ins.value);
          c.f64ReinterpretI64();
        } else {
          this.loadValue(ins.value);
        }
        return;
      case 'trunc': {
        this.loadValue(ins.value);
        const bits = typeWidth(to) * 8;
        if (bits >= 64) return;
        if (isUnsigned(to)) {
          c.i64Const((1n << BigInt(bits)) - 1n);
          c.bin('i64.and');
        } else {
          this.emitSignExtend(bits);
        }
        return;
      }
      case 'zext': {
        this.loadValue(ins.value);
        const bits = typeWidth(from) * 8;
        if (bits < 64) {
          c.i64Const((1n << BigInt(bits)) - 1n);
          c.bin('i64.and');
        }
        return;
      }
      case 'sext': {
        this.loadValue(ins.value);
        const bits = typeWidth(from) * 8;
        if (bits < 64) this.emitSignExtend(bits);
        return;
      }
      case 'ptrtoint':
      case 'inttoptr':
        this.loadValue(ins.value);
        return;
      case 'sitofp':
        this.loadValue(ins.value);
        c.f64ConvertI64S();
        return;
      case 'uitofp': {
        this.loadValue(ins.value);
        const bits = typeWidth(from) * 8;
        if (bits < 64) {
          c.i64Const((1n << BigInt(bits)) - 1n);
          c.bin('i64.and');
        }
        c.f64ConvertI64U();
        return;
      }
      case 'fptosi':
        if (!isFloat(from) || from.kind !== 'f64') {
          throw new MirCodegenError('only f64 -> integer conversions are supported', this.fn);
        }
        this.loadValue(ins.value);
        c.i64TruncF64S();
        return;
      case 'fptoui':
        if (!isFloat(from) || from.kind !== 'f64') {
          throw new MirCodegenError('only f64 -> integer conversions are supported', this.fn);
        }
        this.loadValue(ins.value);
        c.i64TruncF64U();
        return;
      case 'fpext':
      case 'fptrunc':
        if (!isFloat(from) || !isFloat(to) || from.kind !== 'f64' || to.kind !== 'f64') {
          throw new MirCodegenError('f32 conversions are not supported yet', this.fn);
        }
        this.loadValue(ins.value);
        return;
      default:
        throw new MirCodegenError(`unsupported cast '${ins.cast}'`, this.fn);
    }
  }

  /** @param {number} bits */
  emitSignExtend(bits) {
    const c = this.c;
    if (bits === 8) c.i64Extend8S();
    else if (bits === 16) c.i64Extend16S();
    else if (bits === 32) c.i64Extend32S();
    else if (bits === 1) {
      // 0 - (x & 1) leaves 0 or -1.
      c.localSet(this.tmpI64);
      c.i64Const(0);
      c.localGet(this.tmpI64);
      c.i64Const(1);
      c.bin('i64.and');
      c.bin('i64.sub');
    } else {
      throw new MirCodegenError(`cannot sign-extend ${bits} bits`, this.fn);
    }
  }

  /** @param {any} ins */
  emitCall(ins) {
    if (!ins.calleeValue) {
      const name = ins.callee;
      if (SPECIAL_PRINTS.has(name)) {
        this.emitSpecialPrint(ins);
        return;
      }
      if (this.cfg.fnIndex.has(name)) {
        this.emitDirectCall(name, ins);
        return;
      }
      if (this.cfg.rt.has(name)) {
        this.emitRuntimeCall(name, ins);
        return;
      }
      throw new MirCodegenError(
        `unresolved external function '${name}' (not available on wasm)`, this.fn);
    }
    this.emitIndirectCall(ins);
  }

  /** @param {string} name @param {any} ins */
  emitDirectCall(name, ins) {
    const callee = this.module.functions.find((f) => f.name === name);
    if (!callee) throw new MirCodegenError(`missing function '${name}'`, this.fn);
    const args = ins.args || [];
    args.forEach((arg, i) => this.loadArg(arg, callee.params[i]?.type));
    this.c.call(this.cfg.fnIndex.get(name));
    this.emitCallResult(ins, callee.retType);
  }

  /** @param {any} ins */
  emitIndirectCall(ins) {
    const fnType = this.typeOf(ins.calleeValue);
    const ft = fnType && fnType.kind === 'ptr' ? fnType.elem : fnType;
    if (!ft || ft.kind !== 'func') {
      throw new MirCodegenError(
        `call target ${typeName(fnType)} is not a function pointer`, this.fn);
    }
    for (let i = 0; i < (ins.args || []).length; i++) {
      this.loadArg(ins.args[i], ft.params[i]);
    }
    this.loadValue(ins.calleeValue);
    this.c.i32WrapI64();
    const typeIdx = this.cfg.wasm.type(
      ft.params.map(wasmParamType), wasmResultTypes(ft.ret));
    this.c.callIndirect(typeIdx);
    this.emitCallResult(ins, ft.ret);
  }

  /** @param {string} argId @param {any} [target] */
  loadArg(argId, target) {
    const actual = this.typeOf(argId);
    this.loadValue(argId);
    if (!target) return;
    if (isFloat(target)) {
      if (target.kind !== 'f64') {
        throw new MirCodegenError('f32 arguments are not supported yet', this.fn);
      }
      if (!isFloat(actual)) this.c.f64ConvertI64S();
    } else if (isFloat(actual)) {
      this.c.i64TruncF64S();
    }
  }

  /** @param {any} ins @param {any} retType */
  emitCallResult(ins, retType) {
    const c = this.c;
    if (!ins.id) return;
    if (isAggregate(retType)) {
      const off = this.callRetOffsets.get(ins.id);
      if (off === undefined) {
        throw new MirCodegenError(`no return buffer for ${ins.id}`, this.fn);
      }
      c.localSet(this.tmpI32);
      c.localGet(this.fp).i32Const(off).i32Add().i64ExtendI32U();
      c.localGet(this.tmpI32).i64ExtendI32U();
      c.i64Const(Math.max(1, typeWidth(retType)));
      c.call(this.cfg.rt.get('__memcpy'));
      c.localSet(this.tmpI64);
      c.localGet(this.fp).localGet(this.tmpI64).i64Store(this.slots.get(ins.id));
      return;
    }
    if (isFloat(retType)) {
      if (retType.kind !== 'f64') {
        throw new MirCodegenError('f32 results are not supported yet', this.fn);
      }
      c.localSet(this.tmpF64);
      c.localGet(this.fp).localGet(this.tmpF64).f64Store(this.slots.get(ins.id));
      return;
    }
    c.localSet(this.tmpI64);
    c.localGet(this.fp).localGet(this.tmpI64).i64Store(this.slots.get(ins.id));
  }

  /** @param {string} name @param {any} ins */
  emitRuntimeCall(name, ins) {
    if (PRINT_INT_HELPERS.has(name)) {
      const args = ins.args || [];
      this.loadValue(args[0]);
      if (args[1]) this.loadValue(args[1]); else this.c.i64Const(0);
      if (args[2]) this.loadValue(args[2]); else this.c.i64Const(0);
      this.c.call(this.cfg.rt.get(name));
      return;
    }
    if (PRINT_STRING_HELPERS.has(name)) {
      this.loadValue((ins.args || [])[0]);
      this.c.call(this.cfg.rt.get(name));
      return;
    }
    if (name === '__print_float') {
      const args = ins.args || [];
      this.loadValue(args[0]);
      if (args[1]) this.loadValue(args[1]); else this.c.i64Const(6);
      this.c.call(this.cfg.rt.get(name));
      return;
    }
    const sig = RUNTIME_SIGNATURES[name];
    if (!sig) throw new MirCodegenError(`runtime helper '${name}' is not available`, this.fn);
    const args = ins.args || [];
    sig.params.forEach((p, i) => {
      if (args[i] === undefined) throw new MirCodegenError(
        `runtime helper '${name}' is missing argument ${i}`, this.fn);
      this.loadArg(args[i], { kind: p });
    });
    this.c.call(this.cfg.rt.get(name));
    if (sig.results.length && ins.id) {
      if (sig.results[0] === 'f64') {
        this.c.localSet(this.tmpF64);
        this.c.localGet(this.fp).localGet(this.tmpF64).f64Store(this.slots.get(ins.id));
      } else {
        this.c.localSet(this.tmpI64);
        this.c.localGet(this.fp).localGet(this.tmpI64).i64Store(this.slots.get(ins.id));
      }
    }
  }

  /** @param {any} ins */
  emitSpecialPrint(ins) {
    const c = this.c;
    const args = ins.args || [];
    switch (ins.callee) {
      case '__println':
        this.newline();
        return;
      case '__println_int':
        this.loadValue(args[0]);
        c.i64Const(0).i64Const(0).call(this.cfg.rt.get('__print_int'));
        this.newline();
        return;
      case '__println_str':
        this.loadValue(args[0]);
        c.call(this.cfg.rt.get('__print_str'));
        this.newline();
        return;
      case '__println_float':
        this.loadValue(args[0]);
        c.i64Const(6).call(this.cfg.rt.get('__print_float'));
        this.newline();
        return;
      case '__puts':
        this.loadValue(args[0]);
        c.call(this.cfg.rt.get('__print_str'));
        this.newline();
        this.storeConst(ins.id, ins.retType, 0);
        return;
      case '__putchar':
        if (ins.id) {
          this.loadValue(args[0]);
          c.localSet(this.tmpI64);
          c.localGet(this.fp).localGet(this.tmpI64)
            .i64Store(this.slots.get(ins.id));
        }
        this.loadValue(args[0]);
        c.call(this.cfg.rt.get('__print_char'));
        return;
      case '__printf':
        this.emitPrintf(ins);
        this.storeConst(ins.id, ins.retType, 0);
        return;
      default:
        throw new MirCodegenError(`unsupported print helper '${ins.callee}'`, this.fn);
    }
  }

  newline() {
    this.c.i64Const(10).call(this.cfg.rt.get('__print_char'));
  }

  /** @param {any} ins */
  emitPrintf(ins) {
    const c = this.c;
    const args = ins.args || [];
    if (!args.length) throw new MirCodegenError('printf without a format string', this.fn);
    const raw = this.formatBytes(args[0]);
    if (!raw) {
      throw new MirCodegenError('printf format must be a literal string global', this.fn);
    }
    const nul = raw.indexOf(0);
    const format = nul === -1 ? raw : raw.subarray(0, nul);
    let argi = 1;
    let i = 0;
    while (i < format.length) {
      const ch = format[i];
      if (ch !== 0x25) {
        this.printCharConst(ch);
        i++;
        continue;
      }
      if (i + 1 >= format.length) break;
      if (format[i + 1] === 0x25) {
        this.printCharConst(0x25);
        i += 2;
        continue;
      }
      const { spec, width, precision, zeroPad, next } =
        parsePrintfConversion(format, i, this.fn);
      i = next;
      const arg = args[argi++];
      if (arg === undefined) {
        throw new MirCodegenError(`printf is missing an argument for '%${spec}'`, this.fn);
      }
      this.emitPrintConversion(spec, arg, width, precision, zeroPad);
    }
  }

  /** @param {string} spec @param {string} argId @param {number} width */
  emitPrintConversion(spec, argId, width, precision, zeroPad) {
    const c = this.c;
    if (spec === 's') {
      this.loadValue(argId);
      c.call(this.cfg.rt.get('__print_str'));
      return;
    }
    if (spec === 'c') {
      this.loadValue(argId);
      c.call(this.cfg.rt.get('__print_char'));
      return;
    }
    if (spec === 'p') {
      this.loadValue(argId);
      c.call(this.cfg.rt.get('__print_ptr'));
      return;
    }
    if (spec === 'f' || spec === 'F' || spec === 'g' || spec === 'G') {
      this.loadValue(argId);
      c.i64Const(precision === null ? 6 : precision);
      c.call(this.cfg.rt.get('__print_float'));
      return;
    }
    const name = {
      d: '__print_int', i: '__print_int',
      u: '__print_uint',
      x: '__print_hex', X: '__print_HEX',
      o: '__print_oct',
    }[spec];
    if (!name) {
      throw new MirCodegenError(`printf conversion '%${spec}' is not supported`, this.fn);
    }
    this.loadValue(argId);
    c.i64Const(width);
    c.i64Const(zeroPad ? 0x30 : 0x20);
    c.call(this.cfg.rt.get(name));
  }

  /** @param {number} ch */
  printCharConst(ch) {
    this.c.i64Const(ch).call(this.cfg.rt.get('__print_char'));
  }

  /** @param {string} id */
  formatBytes(id) {
    let cur = id;
    for (let depth = 0; depth < 8; depth++) {
      const def = this.defs.get(cur);
      if (!def) return null;
      if (def.op === 'cast' && def.cast === 'bitcast') {
        cur = def.value;
        continue;
      }
      if (def.op !== 'addr') return null;
      const g = (this.module.globals || []).find((x) => x.name === def.global);
      if (!g || !g.init) return null;
      return globalByteValue(g);
    }
    return null;
  }

  /** @param {string} dstId @param {string} srcId @param {any} type */
  copyAggregate(dstId, srcId, type) {
    this.loadPtr(dstId);
    this.c.i64ExtendI32U();
    this.loadValue(srcId);
    this.c.i64Const(Math.max(1, typeWidth(type)));
    this.c.call(this.cfg.rt.get('__memcpy')).drop();
  }

  /**
   * Store a computed value into its SSA slot. The slot address is pushed first,
   * so the value producer can leave its result directly on the operand stack.
   * @param {string} id @param {any} type @param {() => void} produce
   */
  storeValue(id, type, produce) {
    if (!id) {
      produce();
      return;
    }
    const off = this.slots.get(id);
    if (off === undefined) throw new MirCodegenError(`no slot for value ${id}`, this.fn);
    this.c.localGet(this.fp);
    produce();
    if (isFloat(type)) {
      if (type.kind !== 'f64') throw new MirCodegenError('f32 values are not supported yet', this.fn);
      this.c.f64Store(off);
    } else {
      this.c.i64Store(off);
    }
  }

  /** @param {string|undefined} id @param {any} type @param {number} value */
  storeConst(id, type, value) {
    if (!id) return;
    this.storeValue(id, type, () => {
      if (isFloat(type)) this.c.f64Const(value);
      else this.c.i64Const(value);
    });
  }

  /** @param {string} id */
  loadValue(id) {
    const def = this.defs.get(id);
    if (!def) throw new MirCodegenError(`no definition for value ${id}`, this.fn);
    const type = this.valueType(def);
    const off = this.slots.get(id);
    if (off === undefined) throw new MirCodegenError(`no slot for value ${id}`, this.fn);
    this.c.localGet(this.fp);
    if (isFloat(type)) {
      if (type.kind !== 'f64') throw new MirCodegenError('f32 values are not supported yet', this.fn);
      this.c.f64Load(off);
    } else {
      this.c.i64Load(off);
    }
  }

  /** @param {string} id */
  loadPtr(id) {
    this.loadValue(id);
    this.c.i32WrapI64();
  }

  /** @param {any} type */
  emitLoadTyped(type) {
    const c = this.c;
    if (isAggregate(type)) throw new MirCodegenError(`load of aggregate ${typeName(type)}`, this.fn);
    if (isFloat(type)) {
      if (type.kind !== 'f64') throw new MirCodegenError('f32 values are not supported yet', this.fn);
      c.f64Load();
      return;
    }
    const width = typeWidth(type);
    if (width === 1) {
      if (isUnsigned(type)) c.i32Load8U().i64ExtendI32U();
      else c.i32Load8S().i64ExtendI32S();
    } else if (width === 2) {
      if (isUnsigned(type)) c.i32Load16U().i64ExtendI32U();
      else c.i32Load16S().i64ExtendI32S();
    } else if (width === 4) {
      if (isUnsigned(type)) c.i64Load32U();
      else c.i64Load32S();
    } else {
      c.i64Load();
    }
  }

  /** @param {any} type */
  emitStoreTyped(type) {
    const c = this.c;
    if (!type) throw new MirCodegenError('store without a value type', this.fn);
    if (isAggregate(type)) throw new MirCodegenError(`store of aggregate ${typeName(type)}`, this.fn);
    if (isFloat(type)) {
      if (type.kind !== 'f64') throw new MirCodegenError('f32 values are not supported yet', this.fn);
      c.f64Store();
      return;
    }
    const width = typeWidth(type);
    if (width === 1) c.i32WrapI64().i32Store8();
    else if (width === 2) c.i32WrapI64().i32Store16();
    else if (width === 4) c.i32WrapI64().i32Store();
    else c.i64Store();
  }

  /** @param {string} id */
  typeOf(id) {
    const def = this.defs.get(id);
    if (!def) throw new MirCodegenError(`no definition for value ${id}`, this.fn);
    return this.valueType(def);
  }

  /** @param {any} def */
  valueType(def) {
    switch (def.op) {
      case 'const': case 'load': case 'binop': case 'unop':
      case 'icmp': case 'fcmp':
      case 'phi': case 'select': return def.type;
      case 'param': return def.type;
      case 'cast': return def.to;
      case 'alloca': return { kind: 'ptr', elem: def.type };
      case 'gep': return { kind: 'ptr', elem: def.elemType };
      case 'addr': return { kind: 'ptr', elem: def.elemType };
      case 'funcaddr': return def.type;
      case 'call': return def.retType;
      default: return null;
    }
  }

  /** @param {string} id */
  defsValueType(id) {
    const def = this.defs.get(id);
    return def ? this.valueType(def) : null;
  }
}

/** @param {string} pred */
function icmpName(pred) {
  return {
    eq: 'eq', ne: 'ne',
    slt: 'lt_s', sle: 'le_s', sgt: 'gt_s', sge: 'ge_s',
    ult: 'lt_u', ule: 'le_u', ugt: 'gt_u', uge: 'ge_u',
  }[pred];
}

/** @param {string} pred */
function fcmpName(pred) {
  return {
    oeq: 'eq', one: 'ne', olt: 'lt', ole: 'le', ogt: 'gt', oge: 'ge',
  }[pred];
}

/** @param {any} module @param {any} layout @param {number} dataBase @param {Map<string,number>} tableIndex */
function buildData(module, layout, dataBase, tableIndex) {
  const buf = Buffer.alloc(Math.max(1, layout.size));
  for (const g of module.globals || []) {
    if (isExternal(g)) continue;
    const off = layout.offsets.get(g.name);
    if (off === undefined) continue;
    if (g.kind === 'bytes') {
      const s = Buffer.from(String(g.bytes || ''), 'utf8');
      const room = Math.max(1, g.count ?? (s.length + 1));
      s.copy(buf, off, 0, Math.min(s.length, room));
      continue;
    }
    writeInit(buf, off, g.type, g.init || { kind: 'zero' }, {
      dataBase, tableIndex, layout,
    });
  }
  return buf;
}

/** @param {Buffer} buf @param {number} off @param {any} type @param {any} init @param {any} ctx */
function writeInit(buf, off, type, init, ctx) {
  const end = off + Math.max(1, typeWidth(type));
  if (end > buf.length) return;
  switch (init.kind) {
    case 'zero':
      return;
    case 'int':
      writeInteger(buf, off, type, init.value);
      return;
    case 'float':
      if (type.kind === 'f32') buf.writeFloatLE(Number(init.value), off);
      else buf.writeDoubleLE(Number(init.value), off);
      return;
    case 'bytes': {
      const s = Buffer.from(String(init.value || ''), 'utf8');
      const room = Math.max(0, typeWidth(type));
      s.copy(buf, off, 0, Math.min(s.length, room));
      return;
    }
    case 'addr': {
      const target = ctx.layout.offsets.get(init.global);
      if (target === undefined) {
        throw new MirCodegenError(
          `global initializer references '${init.global}' with no storage`);
      }
      buf.writeBigUInt64LE(BigInt(ctx.dataBase + target), off);
      return;
    }
    case 'func': {
      const idx = ctx.tableIndex.get(init.name);
      if (idx === undefined) {
        throw new MirCodegenError(
          `global initializer references undefined function '${init.name}'`);
      }
      buf.writeBigUInt64LE(BigInt(idx), off);
      return;
    }
    case 'array': {
      const elem = type.elem || { kind: 'i64' };
      const stride = Math.max(1, typeWidth(elem));
      for (let i = 0; i < init.elems.length; i++) {
        writeInit(buf, off + i * stride, elem, init.elems[i], ctx);
      }
      return;
    }
    case 'struct': {
      const fields = type.fields || [];
      const names = init.names || fields.map((f) => f.name);
      init.elems.forEach((item, i) => {
        const name = names[i];
        const f = fields.find((x) => x.name === name) || fields[i];
        if (!f) return;
        writeInit(buf, off + f.offset, f.type, item, ctx);
      });
      return;
    }
    default:
      throw new MirCodegenError(`unknown global initializer '${init.kind}'`);
  }
}

/** @param {Buffer} buf @param {number} off @param {any} type @param {number} value */
function writeInteger(buf, off, type, value) {
  const v = BigInt(value ?? 0);
  const width = type && (type.kind === 'ptr' || type.kind === 'func')
    ? 8 : Math.max(1, typeWidth(type));
  if (width === 8) buf.writeBigUInt64LE(BigInt.asUintN(64, v), off);
  else if (width === 4) buf.writeUInt32LE(Number(BigInt.asUintN(32, v)), off);
  else if (width === 2) buf.writeUInt16LE(Number(BigInt.asUintN(16, v)), off);
  else buf.writeUInt8(Number(BigInt.asUintN(8, v)), off);
}
