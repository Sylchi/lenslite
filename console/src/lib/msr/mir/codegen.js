/**
 * Shared MIR -> machine code generator.
 *
 * Both target back ends consume the same verified MIR and provide only the
 * small amount of target vocabulary this module needs: an assembler class, the
 * encoder namespace, the runtime emitter, and the indirect-call form.
 *
 * Register model: MIR is SSA and target-independent, so every SSA value lives
 * in an 8-byte frame slot. Blocks load their operands from slots into a small
 * scratch set, compute, and store results. No value is kept in a register
 * across a call, which makes the internal calling convention trivial: the
 * first eight arguments travel in source registers 0..7 and the rest on the
 * stack, exactly what the freestanding runtime already expects.
 */

import { PAGE, align } from '../lang/cppcodegen.js';
import { flag, debug, env } from '../debug.js';
import { parseArenaBytes } from '../lang/cppcodegen.js';
import { lowerProgram } from './lower.js';
import { verifyModule } from './verify.js';
import {
  typeWidth, typeAlign, isInt, isFloat, isPtr, isAggregate, isVoid, typeName,
  isUnsigned,
} from './types.js';
import { globalByteValue } from './initdata.js';
import { instructionProduces } from './ir.js';
import { findEntry } from './emit.js';
import { MirCodegenError } from '../errors.js';
import { moduleFromCodegen } from '../link/module.js';

export { MirCodegenError } from '../errors.js';

const HANDLER_STACK = 256;
const FREE_LIST = 8192;
/** `document` text buffer: 8 KiB of application-visible in-memory DOM text. */
const DOCUMENT_BYTES = 8192;
/** UEFI runtime state: SerialIo + GOP interface, mode and framebuffer data. */
const UEFI_STATE_BYTES = 128;

/** Round `n` up to a positive multiple of `a`. */
function alignUp(n, a) {
  return a <= 1 ? n : Math.ceil(n / a) * a;
}

/**
 * Very small data-segment layout builder. Offsets are text-independent, which
 * is what lets the two-pass measure/emit flow reuse the same layout.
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
 * Parse one printf conversion after the `%`, shared by the native and wasm
 * printf expanders. `i` points at the `%`; the caller handles `%%` first.
 *
 * @param {Uint8Array} format
 * @param {number} i index of `%`
 * @param {string} [fn] function name for error messages
 * @returns {{spec: string, width: number, precision: number|null,
 *   zeroPad: boolean, next: number}}
 */
export function parsePrintfConversion(format, i, fn = '') {
  let j = i + 1;
  let zeroPad = false;
  while (j < format.length && '-+ 0#'.includes(String.fromCharCode(format[j]))) {
    if (format[j] === 0x30) zeroPad = true;
    j++;
  }
  let width = 0;
  while (j < format.length && format[j] >= 0x30 && format[j] <= 0x39) {
    width = width * 10 + (format[j] - 0x30);
    j++;
  }
  let precision = null;
  if (j < format.length && format[j] === 0x2e) {
    j++;
    precision = 0;
    while (j < format.length && format[j] >= 0x30 && format[j] <= 0x39) {
      precision = precision * 10 + (format[j] - 0x30);
      j++;
    }
  }
  while (j < format.length && 'hljztL'.includes(String.fromCharCode(format[j]))) j++;
  if (j >= format.length) throw new MirCodegenError('truncated printf conversion', fn);
  return { spec: String.fromCharCode(format[j]), width, precision, zeroPad, next: j + 1 };
}

/**
 * Create a `generate(program, opts)` function bound to one target.
 *
 * @param {{
 *   targetName: string,
 *   Asm: any,
 *   enc: any,
 *   emitRuntime: Function,
 *   textBase: number,
 *   usesZmmFlag?: boolean,
 *   usesRtInit?: boolean,
 *   indirectCall: (a: any, reg: number) => void,
 * }} cfg
 */
export function createMirGenerate(cfg) {
  const {
    Asm, enc, emitRuntime, textBase, indirectCall,
  } = cfg;
  const targetName = cfg.targetName;
  const labelsAreBytes = !!cfg.labelsAreBytes;
  const uefi = !!cfg.uefi;

  /**
   * @param {any} program
   * @param {{
   *   base?: number,
   *   entryName?: string,
   *   progress?: boolean|Function,
   *   strict?: boolean,
   *   relocatable?: boolean,
   * }} [opts]
   */
  return function generate(program, opts = {}) {
    const base = opts.base ?? textBase;
    const relocatable = opts.relocatable === true;
    const report = typeof opts.progress === 'function' ? opts.progress
      : opts.progress ? (msg) => process.stderr.write(`  ${msg}\n`) : null;
    const t0 = Date.now();

    const module = lowerProgram(program, {
      name: program.name || 'module',
      target: { arch: targetName },
      strict: opts.strict,
    });
    const check = verifyModule(module);
    if (!check.ok) {
      throw new MirCodegenError(
        `verification failed:\n${check.errors.join('\n')}`);
    }

    const entry = findEntry(module, opts.entryName);
    const layout = buildLayout(module, cfg.usesZmmFlag, env('ARENA'), uefi);

    /** @param {number} dataVaddr */
    const emitText = (dataVaddr) => {
      const a = new Asm(base);
      const ctx = new FunctionEmitter(a, module, layout, dataVaddr, cfg, labelsAreBytes);

      const zmmFlagAddr = cfg.usesZmmFlag
        ? dataVaddr + layout.zmmFlagOff : undefined;
      const heapMetaAddr = dataVaddr + layout.heapMetaOff;
      const freeAddr = layout.freeOff === null ? undefined : dataVaddr + layout.freeOff;
      const uefiCfg = uefi ? {
        imageHandleAddr: dataVaddr + layout.imageHandleOff,
        systemTableAddr: dataVaddr + layout.systemTableOff,
      } : undefined;
      // Runtime surfaces: console is the serial/UART sink, `document` is a plain
      // in-memory buffer and `window` is backed by the GOP framebuffer. The
      // runtime emits only the helpers the layout actually provides.
      const runtimeCfg = {
        uefi,
        uart: uefi && layout.uefiStateOff !== null,
        documentAddr: layout.documentOff === null
          ? undefined : dataVaddr + layout.documentOff,
        documentCap: DOCUMENT_BYTES,
        stateAddr: layout.uefiStateOff === null
          ? undefined : dataVaddr + layout.uefiStateOff,
        ...(uefiCfg || {}),
      };
      emitRuntime(a, zmmFlagAddr, heapMetaAddr, freeAddr, runtimeCfg);

      const startOffset = position(a);
      a.label('__start');
      a.emit(enc.stpPre(29, 30, 31, -16));
      a.emit(enc.addImm(29, 31, 0));
      if (uefi) {
        if (cfg.uefiNormalizeArgs) cfg.uefiNormalizeArgs(a);
        a.addr(6, uefiCfg.imageHandleAddr);
        a.emit(enc.str(0, 6, 0));
        a.addr(6, uefiCfg.systemTableAddr);
        a.emit(enc.str(1, 6, 0));
      }
      a.emit(enc.movz(28, 0));
      a.addr(27, dataVaddr + layout.handlerStackOff);
      if (cfg.usesRtInit) a.bl('__rt_init');
      if (module.init) a.bl(module.init);
      if (uefi) {
        // Pass (ImageHandle, SystemTable) to main and return EFI_STATUS.
        a.addr(0, uefiCfg.imageHandleAddr);
        a.emit(enc.ldr(0, 0, 0));
        a.addr(1, uefiCfg.systemTableAddr);
        a.emit(enc.ldr(1, 1, 0));
        if (labelsAreBytes) a.emit(enc.subImm(31, 31, 8));
        a.bl(entry.name);
        if (isVoid(entry.retType)) a.movImm(0, 0);
        a.emit(enc.addImm(31, 29, 0));
        a.emit(enc.ldpPost(29, 30, 31, 16));
        a.emit(enc.ret());
      } else {
        // At process entry argc/argv sit just above the caller frame pointer.
        a.emit(enc.ldr(0, 29, 8));
        a.emit(enc.addImm(1, 29, 16));
        a.bl(entry.name);
        if (isVoid(entry.retType)) a.movImm(0, 0);
        a.bl('__exit');
      }

      for (const fn of module.functions) ctx.emitFunction(fn);

      return { a, startOffset };
    };

    // Pass 1 measures the text length with representative (in-range) data
    // addresses so x86 movabs/mov r32 choices match the final pass.
    const measured = emitText(base);
    const textLen = labelsAreBytes
      ? measured.a.bytes.length : measured.a.words.length * 4;
    // Relocatable output keeps the placeholder data base so both passes emit
    // identical instruction lengths; the link stage assigns the real address.
    const dataVaddr = relocatable ? base : base + align(textLen, PAGE);

    // Pass 2 emits the final text; data addresses are now stable.
    const real = emitText(dataVaddr);
    const text = relocatable ? real.a.toBuffer() : real.a.finalize();

    const dataRelocations = [];
    const data = buildData(module, layout, dataVaddr, real.a, labelsAreBytes, {
      relocatable,
      relocations: dataRelocations,
    });
    const entryOffset = labelsAreBytes
      ? real.startOffset : real.startOffset * 4;

    /** @type {import('../link/module.js').ModuleSymbol[]} */
    const dataSymbols = [];
    for (const g of module.globals || []) {
      if (isExternal(g)) continue;
      const off = layout.offsets.get(g.name);
      if (off === undefined) continue;
      dataSymbols.push({
        name: g.name,
        section: 'data',
        offset: off,
        size: Math.max(1, typeWidth(g.type)),
        binding: g.linkage === 'internal' ? 'local' : 'global',
        type: 'object',
      });
    }
    const linkedModule = relocatable
      ? moduleFromCodegen({
        name: module.name || 'module',
        arch: targetName === 'aarch64' ? 'aarch64' : 'x86_64',
        asm: real.a,
        data,
        dataBase: dataVaddr,
        dataSymbols,
        dataRelocations,
        labelsAreBytes,
        entry: '__start',
        heap: layout.heapBytes > 0
          ? { metaOff: layout.heapMetaOff, bytes: layout.heapBytes }
          : null,
        bindingForLabel: (label) => (label.startsWith('__') ? 'local' : 'global'),
      })
      : null;

    if (report) {
      report(`mir codegen: ${module.functions.length} functions, ` +
        `${textLen} bytes in ${Date.now() - t0} ms`);
    }

    return {
      text,
      data,
      entryOffset,
      dataVaddr,
      textLen,
      entryName: entry.name,
      functions: module.functions.map((f) => f.name),
      labels: debug('SYMBOL_MAP') ? real.a.labels : null,
      labelsAreBytes,
      stubbed: module.stubs || [],
      strings: (module.globals || []).filter(
        (g) => g.init && g.init.kind === 'bytes').length,
      dataSize: data.length,
      heap: layout.heapBytes > 0
        ? { metaOff: layout.heapMetaOff, bytes: layout.heapBytes }
        : null,
      // Base-relocation records for PE targets (absolute words in .text and
      // .data). ELF writers ignore them.
      textRelocs: real.a.relocs || [],
      dataRelocs: layout.relocs,
      module,
      relocModule: linkedModule,
    };
  };
}

/** Current text position in target units (words on AArch64, bytes on x86). */
function position(a) {
  return a.bytes ? a.bytes.length : a.words.length;
}

/** @param {any} a @param {string} name @param {boolean} bytes */
function labelAddress(a, name, bytes) {
  const pos = a.labels.get(name);
  if (pos === undefined) throw new MirCodegenError(`undefined label '${name}'`);
  return bytes ? a.base + pos : a.base + pos * 4;
}

/**
 * Partition the data segment. Every offset here is independent of the text
 * length, so both text passes use the same layout.
 * @param {any} module @param {boolean} zmm @param {string|undefined} arena
 * @param {boolean} [uefi] reserve ImageHandle/SystemTable slots
 */
function buildLayout(module, zmm, arena, uefi) {
  const layout = new DataLayout();
  const l = {
    handlerStackOff: layout.scratch(HANDLER_STACK, 16),
    zmmFlagOff: null,
    heapMetaOff: 0,
    freeOff: null,
    heapBytes: 0,
    imageHandleOff: 0,
    systemTableOff: 0,
    /** UEFI SerialIo/GOP runtime state (pointers, framebuffer mode). */
    uefiStateOff: null,
    /** Application-visible `document` text buffer. */
    documentOff: layout.scratch(DOCUMENT_BYTES, 8),
    /** @type {number[]} offsets of absolute pointer words in the data image */
    relocs: [],
    offsets: layout.offsets,
    size: 0,
  };
  if (zmm) l.zmmFlagOff = layout.scratch(1, 1);
  l.heapMetaOff = layout.scratch(16, 8);
  if (uefi) {
    l.imageHandleOff = layout.scratch(8, 8);
    l.systemTableOff = layout.scratch(8, 8);
    l.uefiStateOff = layout.scratch(UEFI_STATE_BYTES, 8);
  }
  const bytes = arena === undefined || arena === ''
    ? (1 << 20) : parseArenaBytes(arena);
  l.heapBytes = Math.max(0, bytes | 0);
  if (l.heapBytes > 0 && !flag('NO_FREELIST')) {
    l.freeOff = layout.scratch(FREE_LIST, 8);
  }
  for (const g of module.globals || []) {
    if (isExternal(g)) continue;
    layout.placeGlobal(g);
  }
  l.size = alignUp(layout.size, 8);
  return l;
}

/** @param {any} g */
function isExternal(g) {
  return g.linkage === 'external';
}

/**
 * Emit one function. Instantiated per textual pass because labels are
 * per-assembler.
 */
class FunctionEmitter {
  /**
   * @param {any} a
   * @param {any} module
   * @param {ReturnType<typeof buildLayout>} layout
   * @param {number} dataVaddr
   * @param {any} cfg
   * @param {boolean} labelsAreBytes
   */
  constructor(a, module, layout, dataVaddr, cfg, labelsAreBytes) {
    this.a = a;
    this.module = module;
    this.layout = layout;
    this.dataVaddr = dataVaddr;
    this.cfg = cfg;
    this.enc = cfg.enc;
    this.labelsAreBytes = labelsAreBytes;
    /** @type {any} */
    this.fn = null;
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
    this.frame = 0;
    this.labelSeq = 0;
  }

  /** @param {any} fn */
  emitFunction(fn) {
    this.fn = fn;
    this.dispatchRet = fn.retType;
    if (fn.name === '__start') throw new MirCodegenError("function name '__start' is reserved", fn);
    this.prepare(fn);
    this.a.label(fn.name);

    const a = this.a;
    const enc = this.enc;
    a.emit(enc.stpPre(29, 30, 31, -16));
    a.emit(enc.addImm(29, 31, 0));
    this.emitFrameAdjust(this.frame);

    // Spill incoming parameters first: materialising alloca pointers below
    // uses register 0 as scratch and would otherwise clobber argument 0.
    fn.params.forEach((p, i) => {
      const slot = this.slots.get(p.id);
      if (i < 8) {
        this.storeSlot(i, slot);
      } else {
        this.loadFrame(0, 16 + (i - 8) * 8);
        this.storeSlot(0, slot);
      }
    });

    // Materialise every alloca pointer into its SSA slot.
    for (const [id, off] of this.allocaOffsets) {
      this.frameAddr(0, off);
      this.storeSlot(0, this.slots.get(id));
    }

    for (const b of fn.blocks) this.emitBlock(b);

    // A well-formed MIR function always terminates every block, but a stray
    // fallthrough still has to reach the epilogue safely.
    this.a.label(this.epilogueLabel());
    this.a.emit(enc.addImm(31, 29, 0));
    this.a.emit(enc.ldpPost(29, 30, 31, 16));
    this.a.emit(enc.ret());
    this.fn = null;
  }

  epilogueLabel() {
    return `${this.fn.name}$epilogue`;
  }

  /** Allocate the frame slots and remember per-value constant data. */
  prepare(fn) {
    this.slots.clear();
    this.defs.clear();
    this.phis.clear();
    this.allocaOffsets.clear();
    this.callRetOffsets.clear();

    let cursor = 0;

    // Allocas first: their storage regions sit at the bottom of the frame.
    for (const b of fn.blocks) {
      for (const ins of b.instrs) {
        if (ins.op === 'alloca') {
          // Every alloca is addressed with the same 8-byte load/store
          // machinery as an SSA slot, so give even 1-byte objects a full slot
          // to keep neighbouring frame objects from being clobbered.
          const size = Math.max(8, typeWidth(ins.type));
          const a = Math.max(8, typeAlign(ins.type));
          const off = alignUp(cursor + size, a);
          this.allocaOffsets.set(ins.id, off);
          cursor = off;
        }
      }
    }

    // Aggregate-returning calls need caller-side storage to receive the value
    // before the callee's frame is reused.
    for (const b of fn.blocks) {
      for (const ins of b.instrs) {
        if (ins.op !== 'call' || !ins.id || !isAggregate(ins.retType)) continue;
        const size = Math.max(8, typeWidth(ins.retType));
        const a = Math.max(8, typeAlign(ins.retType));
        const off = alignUp(cursor + size, a);
        this.callRetOffsets.set(ins.id, off);
        cursor = off;
      }
    }

    const slotFor = (id) => {
      cursor = alignUp(cursor + 8, 8);
      this.slots.set(id, cursor);
    };

    for (const p of fn.params) {
      this.defs.set(p.id, { op: 'param', type: p.type });
      slotFor(p.id);
    }
    for (const b of fn.blocks) {
      for (const ins of b.instrs) {
        this.defs.set(ins.id, ins);
        if (ins.op === 'phi') {
          if (!this.phis.has(b.label)) this.phis.set(b.label, []);
          this.phis.get(b.label).push(ins);
        }
        if (ins.id && instructionProduces(ins.op)) slotFor(ins.id);
      }
    }

    this.frame = alignUp(cursor, 16);
  }

  /** Emit `sub sp, sp, #frame` with the target's immediate rules. */
  emitFrameAdjust(frame) {
    const a = this.a;
    if (!frame) return;
    if (labelsAreBytesFor(this.a)) {
      if (frame > 0x7ffffff0) throw new MirCodegenError('frame too large', this.fn);
      a.emit(this.enc.subImm(31, 31, frame));
      return;
    }
    if (frame > (1 << 20)) throw new MirCodegenError(`frame too large (${frame} bytes)`, this.fn);
    let left = frame;
    while (left > 0) {
      const take = Math.min(4080, left);
      a.emit(this.enc.subImm(31, 31, take));
      left -= take;
    }
  }

  /** Address of a frame object at positive `off` bytes below x29. */
  frameAddr(dst, off) {
    const a = this.a;
    const enc = this.enc;
    if (off <= 4095) {
      a.emit(enc.subImm(dst, 29, off));
    } else {
      // Register 8 is a scratch on both targets; the shared 16 would alias a
      // real x86 register (`rax`) because x86 only has 16 GPRs.
      a.movImm(8, off);
      a.emit(enc.subReg(dst, 29, 8));
    }
  }

  /** Load 8 bytes from [x29 - off] (or [x29 + off] when negative). */
  loadFrame(dst, off) {
    const a = this.a;
    const enc = this.enc;
    if (this.frameRange() < 0 || Math.abs(off) <= this.frameRange()) {
      a.emit(enc.ldur(dst, 29, -off));
      return;
    }
    a.movImm(8, -off);
    a.emit(enc.addReg(8, 8, 29));
    a.emit(enc.ldr(dst, 8, 0));
  }

  /** Store 8 bytes to [x29 - off]. */
  storeFrame(src, off) {
    const a = this.a;
    const enc = this.enc;
    if (this.frameRange() < 0 || Math.abs(off) <= this.frameRange()) {
      a.emit(enc.stur(src, 29, -off));
      return;
    }
    a.movImm(8, -off);
    a.emit(enc.addReg(8, 8, 29));
    a.emit(enc.str(src, 8, 0));
  }

  frameRange() {
    return this.labelsAreBytes ? -1 : 255;
  }

  /** Load an SSA value into `dst`. */
  loadValue(dst, id) {
    const off = this.slots.get(id);
    if (off === undefined) throw new MirCodegenError(`no slot for value ${id}`, this.fn);
    this.loadFrame(dst, off);
  }

  /** Store `src` as an SSA value with id `id`. */
  storeValue(src, id) {
    const off = this.slots.get(id);
    if (off === undefined) throw new MirCodegenError(`no slot for value ${id}`, this.fn);
    this.storeSlot(src, off);
  }

  /** Load/store a raw frame slot (positive offset below x29). */
  loadSlot(dst, off) {
    this.loadFrame(dst, off);
  }

  storeSlot(src, off) {
    this.storeFrame(src, off);
  }

  /** Load/store through a pointer held in a register, using a MIR type. */
  loadTyped(dst, base, off, type) {
    const a = this.a;
    const enc = this.enc;
    if (isAggregate(type)) {
      throw new MirCodegenError(`load of aggregate ${typeName(type)}`, this.fn);
    }
    if (isFloat(type)) {
      if (type.kind !== 'f64') {
        throw new MirCodegenError('f32 values are not supported yet', this.fn);
      }
      a.emit(enc.ldur(dst, base, off));
      return;
    }
    const width = typeWidth(type);
    if (width === 1) {
      a.emit(enc.ldrb(dst, base, off));
      if (!isUnsigned(type)) a.emit(enc.truncReg(dst, 8, false));
    } else if (width === 2) {
      a.emit(enc.ldrh(dst, base, off));
      a.emit(enc.truncReg(dst, 16, false));
    } else if (width === 4) {
      // x86 has ldr32; AArch64 splits the unscaled and general forms.
      if (enc.ldur32) a.emit(enc.ldur32(dst, base, off));
      else a.emit(enc.ldr32(dst, base, off));
      if (!isUnsigned(type)) a.emit(enc.truncReg(dst, 32, false));
    } else {
      a.emit(enc.ldur(dst, base, off));
    }
  }

  storeTyped(src, base, off, type) {
    const a = this.a;
    const enc = this.enc;
    if (isAggregate(type)) {
      throw new MirCodegenError(`store of aggregate ${typeName(type)}`, this.fn);
    }
    if (isFloat(type) && type.kind !== 'f64') {
      throw new MirCodegenError('f32 values are not supported yet', this.fn);
    }
    const width = typeWidth(type);
    if (width === 1) a.emit(enc.strb(src, base, off));
    else if (width === 2) a.emit(enc.strh(src, base, off));
    else if (width === 4) a.emit(enc.str32(src, base, off));
    else a.emit(enc.stur(src, base, off));
  }

  /** @param {any} b */
  emitBlock(b) {
    this.a.label(this.blockLabel(b.label));
    for (const ins of b.instrs) {
      if (ins.op === 'phi' || ins.op === 'alloca') continue;
      this.emitInstruction(ins, b);
    }
    const term = b.term;
    if (!term) {
      this.a.b(this.epilogueLabel());
      return;
    }
    this.emitTerminator(term, b);
  }

  blockLabel(label) {
    return `${this.fn.name}$${label}`;
  }

  unique(prefix) {
    this.labelSeq++;
    return `${this.fn.name}$${prefix}${this.labelSeq}`;
  }

  /** @param {any} ins @param {any} block */
  emitInstruction(ins, block) {
    const a = this.a;
    const enc = this.enc;
    switch (ins.op) {
      case 'const': {
        if (isPtr(ins.type) && ins.value !== 0) {
          throw new MirCodegenError('non-null pointer constant', this.fn);
        }
        if (isFloat(ins.type)) {
          if (ins.type.kind !== 'f64') throw new MirCodegenError('f32 constants are not supported yet', this.fn);
          a.movImm(0, f64Bits(Number(ins.value)));
        } else {
          a.movImm(0, BigInt(ins.value ?? 0));
        }
        this.storeValue(0, ins.id);
        return;
      }
      case 'load': {
        if (isAggregate(ins.type)) {
          // Aggregate SSA values are addresses: a later store copies from
          // them, and bitcasts extract field addresses from them.
          this.loadValue(0, ins.ptr);
          this.storeValue(0, ins.id);
          return;
        }
        this.loadValue(1, ins.ptr);
        this.loadTyped(0, 1, 0, ins.type);
        this.storeValue(0, ins.id);
        return;
      }
      case 'store': {
        const vt = this.defsValueType(ins.value) || ins.type || null;
        if (vt && isAggregate(vt)) {
          this.copyAggregate(ins, vt);
          return;
        }
        this.loadValue(0, ins.value);
        this.loadValue(1, ins.ptr);
        this.storeTyped(0, 1, 0, vt);
        return;
      }
      case 'gep': {
        this.loadValue(0, ins.base);
        this.loadValue(1, ins.index);
        const stride = Math.max(1, typeWidth(ins.elemType));
        if (stride === 1) {
          a.emit(enc.addReg(0, 0, 1));
        } else if ((stride & (stride - 1)) === 0) {
          let sh = 0;
          while ((1 << sh) < stride) sh++;
          emitShiftLeftConst(a, enc, 1, 1, sh);
          a.emit(enc.addReg(0, 0, 1));
        } else {
          a.movImm(2, stride);
          a.emit(enc.mul(1, 1, 2));
          a.emit(enc.addReg(0, 0, 1));
        }
        this.storeValue(0, ins.id);
        return;
      }
      case 'addr': {
        const off = this.layout.offsets.get(ins.global);
        if (off === undefined) {
          throw new MirCodegenError(
            `global '${ins.global}' has no storage (external or undefined)`, this.fn);
        }
        a.addr(0, this.dataVaddr + off);
        this.storeValue(0, ins.id);
        return;
      }
      case 'funcaddr': {
        a.addr(0, ins.func);
        this.storeValue(0, ins.id);
        return;
      }
      case 'binop':
        this.emitBinop(ins);
        return;
      case 'unop':
        this.emitUnop(ins);
        return;
      case 'icmp': {
        this.loadValue(0, ins.left);
        this.loadValue(1, ins.right);
        a.emit(enc.cmpReg(0, 1));
        this.emitBool(icmpCond(ins.pred), ins.id);
        return;
      }
      case 'fcmp': {
        this.loadValue(0, ins.left);
        this.loadValue(1, ins.right);
        a.emit(enc.fmovFromGpr(0, 0));
        a.emit(enc.fmovFromGpr(1, 1));
        a.emit(enc.fcmp(0, 1));
        this.emitBool(fcmpCond(ins.pred), ins.id);
        return;
      }
      case 'cast':
        this.emitCast(ins);
        return;
      case 'call':
        this.emitCall(ins);
        return;
      case 'select': {
        const t = this.unique('sel.t');
        const f = this.unique('sel.f');
        const end = this.unique('sel.end');
        this.loadValue(0, ins.cond);
        a.cbnz(0, t);
        a.b(f);
        a.label(t);
        this.loadValue(0, ins.left);
        this.storeValue(0, ins.id);
        a.b(end);
        a.label(f);
        this.loadValue(0, ins.right);
        this.storeValue(0, ins.id);
        a.label(end);
        return;
      }
      default:
        throw new MirCodegenError(`unsupported instruction '${ins.op}'`, this.fn);
    }
  }

  /**
   * Copy an aggregate (array/struct/class) between two addresses. Aggregate
   * values are pointers, so this is a memcpy rather than a scalar store.
   * @param {any} ins @param {any} type
   */
  copyAggregate(ins, type) {
    this.loadValue(0, ins.ptr);
    this.loadValue(1, ins.value);
    this.a.movImm(2, Math.max(1, typeWidth(type)));
    this.a.bl('__memcpy');
  }

  /** MIR `store` does not repeat the value type; recover it from the def. */
  defsValueType(id) {
    const def = this.defs.get(id);
    if (!def) return null;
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

  /** Materialise the flags currently in the condition register as 0/1. */
  emitBool(cond, resultId) {
    const a = this.a;
    const t = this.unique('bool.t');
    const f = this.unique('bool.f');
    const end = this.unique('bool.end');
    a.bcond(cond, t);
    a.b(f);
    a.label(t);
    a.movImm(0, 1);
    a.b(end);
    a.label(f);
    a.movImm(0, 0);
    a.label(end);
    this.storeValue(0, resultId);
  }

  emitBinop(ins) {
    const a = this.a;
    const enc = this.enc;
    const t = ins.type;
    if (isFloat(t)) {
      if (t.kind !== 'f64') throw new MirCodegenError('f32 arithmetic is not supported yet', this.fn);
      this.loadValue(0, ins.left);
      this.loadValue(1, ins.right);
      a.emit(enc.fmovFromGpr(0, 0));
      a.emit(enc.fmovFromGpr(1, 1));
      switch (ins.binop) {
        case 'add': a.emit(enc.fadd(0, 0, 1)); break;
        case 'sub': a.emit(enc.fsub(0, 0, 1)); break;
        case 'mul': a.emit(enc.fmul(0, 0, 1)); break;
        case 'fdiv': a.emit(enc.fdiv(0, 0, 1)); break;
        default: throw new MirCodegenError(`unsupported float binop '${ins.binop}'`, this.fn);
      }
      a.emit(enc.fmovToGpr(0, 0));
      this.storeValue(0, ins.id);
      return;
    }

    this.loadValue(0, ins.left);
    this.loadValue(1, ins.right);
    switch (ins.binop) {
      case 'add': a.emit(enc.addReg(0, 0, 1)); break;
      case 'sub': a.emit(enc.subReg(0, 0, 1)); break;
      case 'mul': a.emit(enc.mul(0, 0, 1)); break;
      case 'and': a.emit(enc.andReg(0, 0, 1)); break;
      case 'or': a.emit(enc.orrReg(0, 0, 1)); break;
      case 'xor': a.emit(enc.eorReg(0, 0, 1)); break;
      // Both target encoders read the x86 shift count from source register 1
      // and either accept the same register on AArch64 or ignore it.
      case 'shl': a.emit(enc.lslv(0, 0, 1)); break;
      case 'ashr': a.emit(enc.asrv(0, 0, 1)); break;
      case 'lshr': a.emit(enc.lsrv(0, 0, 1)); break;
      case 'sdiv': a.emit(enc.sdiv(2, 0, 1)); a.emit(enc.movReg(0, 2)); break;
      case 'udiv': a.emit(enc.udiv(2, 0, 1)); a.emit(enc.movReg(0, 2)); break;
      case 'srem':
      case 'urem': {
        a.emit(ins.binop === 'srem' ? enc.sdiv(2, 0, 1) : enc.udiv(2, 0, 1));
        a.emit(enc.msub(3, 2, 1, 0));
        a.emit(enc.movReg(0, 3));
        break;
      }
      case 'frem':
        throw new MirCodegenError("float remainder is not supported", this.fn);
      default:
        throw new MirCodegenError(`unsupported binop '${ins.binop}'`, this.fn);
    }
    this.storeValue(0, ins.id);
  }

  emitUnop(ins) {
    const a = this.a;
    const enc = this.enc;
    this.loadValue(0, ins.operand);
    if (ins.unop === 'neg') {
      if (isFloat(ins.type)) {
        if (ins.type.kind !== 'f64') throw new MirCodegenError('f32 negation is not supported yet', this.fn);
        a.emit(enc.fmovFromGpr(0, 0));
        a.emit(enc.fneg(0, 0));
        a.emit(enc.fmovToGpr(0, 0));
      } else {
        a.emit(enc.neg(0, 0));
      }
    } else if (ins.unop === 'not') {
      if (ins.type.kind === 'i1') {
        a.movImm(1, 1);
        a.emit(enc.eorReg(0, 0, 1));
      } else {
        a.movImm(1, -1);
        a.emit(enc.eorReg(0, 0, 1));
      }
    } else {
      throw new MirCodegenError(`unsupported unop '${ins.unop}'`, this.fn);
    }
    this.storeValue(0, ins.id);
  }

  emitCast(ins) {
    const a = this.a;
    const enc = this.enc;
    const from = ins.from;
    const to = ins.to;
    this.loadValue(0, ins.value);
    switch (ins.cast) {
      case 'bitcast':
        break;
      case 'trunc': {
        const bits = typeWidth(to) * 8;
        if (bits < 64) a.emit(enc.truncReg(0, bits, isUnsigned(to)));
        break;
      }
      case 'zext': {
        const bits = typeWidth(from) * 8;
        if (bits < 64) a.emit(enc.truncReg(0, bits, true));
        break;
      }
      case 'sext': {
        const bits = typeWidth(from) * 8;
        if (bits < 64) a.emit(enc.truncReg(0, bits, false));
        break;
      }
      case 'ptrtoint':
      case 'inttoptr':
        break;
      case 'sitofp':
      case 'uitofp': {
        if (!isFloat(to) || to.kind !== 'f64') {
          throw new MirCodegenError('only integer -> f64 conversions are supported', this.fn);
        }
        a.emit(enc.scvtf(0, 0));
        a.emit(enc.fmovToGpr(0, 0));
        break;
      }
      case 'fptosi':
      case 'fptoui': {
        if (!isFloat(from) || from.kind !== 'f64') {
          throw new MirCodegenError('only f64 -> integer conversions are supported', this.fn);
        }
        a.emit(enc.fmovFromGpr(0, 0));
        a.emit(enc.fcvtzs(0, 0));
        break;
      }
      case 'fpext':
      case 'fptrunc':
        if (!isFloat(from) || !isFloat(to) || from.kind !== 'f64' || to.kind !== 'f64') {
          throw new MirCodegenError('f32 conversions are not supported yet', this.fn);
        }
        break;
      default:
        throw new MirCodegenError(`unsupported cast '${ins.cast}'`, this.fn);
    }
    this.storeValue(0, ins.id);
  }

  emitCall(ins) {
    const name = ins.callee;
    if (!ins.calleeValue) {
      if (name === '__println' || name === '__println_int' ||
          name === '__println_uint' || name === '__println_char' ||
          name === '__println_str' || name === '__println_float') {
        this.emitPrintCall(ins, true);
        return;
      }
      if (name === '__puts' || name === '__putchar') {
        this.emitPutsPutchar(ins);
        return;
      }
      if (name === '__printf') {
        this.emitPrintf(ins);
        return;
      }
      if (name === '__intcat') {
        this.emitGenericCall(ins);
        return;
      }
      if (name === '__floatcat') {
        throw new MirCodegenError(`runtime helper '${name}' is not available`, this.fn);
      }
      if (name === '__snprintf' || name === '__sprintf' || name === '__vsnprintf') {
        throw new MirCodegenError(`runtime helper '${name}' is not supported`, this.fn);
      }
    }
    this.emitGenericCall(ins);
  }

  /** MIR's print family maps onto the freestanding runtime labels. */
  emitPrintCall(ins, newline) {
    const label = {
      __println_int: '__print_int',
      __println_uint: '__print_uint',
      __println_str: '__print_str',
      __println_char: '__print_char',
      __println_float: '__print_float',
    }[ins.callee];
    if (label) {
      const arg = (ins.args || [])[0];
      if (arg) this.loadValue(0, arg);
      this.setupPrintArgs(label);
      this.a.bl(label);
      if (newline) this.printNewline();
      return;
    }
    // Bare `__println()` prints just a newline.
    this.printNewline();
  }

  emitPutsPutchar(ins) {
    const a = this.a;
    const arg = (ins.args || [])[0];
    if (arg) this.loadValue(0, arg);
    if (ins.callee === '__puts') {
      a.bl('__print_str');
      this.printNewline();
      if (ins.id) {
        a.movImm(0, 0);
        this.storeValue(0, ins.id);
      }
    } else {
      // __putchar returns the character it wrote; save it before the runtime
      // syscall overwrites the argument register.
      if (ins.id) this.storeValue(0, ins.id);
      a.bl('__print_char');
    }
  }

  printNewline() {
    this.a.movImm(0, 10);
    this.a.bl('__print_char');
  }

  setupPrintArgs(label) {
    if (label === '__print_float') {
      this.a.movImm(1, 6);
    } else if (label !== '__print_str' && label !== '__print_char') {
      this.a.movImm(1, 0);
      this.a.movImm(2, 0);
    }
  }

  /**
   * Expand the printf family for literal format strings. The MIR keeps the
   * callee name, so the format bytes are available from the `addr` global.
   */
  emitPrintf(ins) {
    const args = ins.args || [];
    if (!args.length) throw new MirCodegenError('printf without a format string', this.fn);
    const raw = this.formatBytes(args[0]);
    if (!raw) {
      throw new MirCodegenError('printf format must be a literal string global', this.fn);
    }
    // Global byte data is NUL-padded to its declared size; the format ends at
    // the first NUL, exactly like the runtime's strlen-based helpers.
    const nul = raw.indexOf(0);
    const format = nul === -1 ? raw : raw.subarray(0, nul);
    let argi = 1;
    let i = 0;
    while (i < format.length) {
      const ch = format[i];
      if (ch !== 0x25) { // '%'
        this.a.movImm(0, ch);
        this.a.bl('__print_char');
        i++;
        continue;
      }
      if (i + 1 >= format.length) break;
      if (format[i + 1] === 0x25) {
        this.a.movImm(0, 0x25);
        this.a.bl('__print_char');
        i += 2;
        continue;
      }
      const { spec, width, precision, zeroPad, next } =
        parsePrintfConversion(format, i, this.fn);
      i = next;
      const arg = args[argi++];
      if (!arg) throw new MirCodegenError(`printf is missing an argument for '%${spec}'`, this.fn);
      this.emitPrintConversion(spec, arg, width, precision, zeroPad);
    }
    if (ins.id) {
      this.a.movImm(0, 0);
      this.storeValue(0, ins.id);
    }
  }

  /** @param {string} spec @param {string} argId @param {number} width */
  emitPrintConversion(spec, argId, width, precision, zeroPad = false) {
    const a = this.a;
    const pad = zeroPad ? 0x30 : 0x20;
    if (spec === 's') {
      this.loadValue(0, argId);
      a.bl('__print_str');
      return;
    }
    if (spec === 'c') {
      this.loadValue(0, argId);
      a.bl('__print_char');
      return;
    }
    if (spec === 'p') {
      this.loadValue(0, argId);
      a.bl('__print_ptr');
      return;
    }
    if (spec === 'f' || spec === 'F' || spec === 'g' || spec === 'G') {
      this.loadValue(0, argId);
      a.movImm(1, precision === null ? 6 : precision);
      a.bl('__print_float');
      return;
    }
    const label = {
      d: '__print_int', i: '__print_int',
      u: '__print_uint',
      x: '__print_hex', X: '__print_HEX',
      o: '__print_oct',
    }[spec];
    if (!label) throw new MirCodegenError(`printf conversion '%${spec}' is not supported`, this.fn);
    this.loadValue(0, argId);
    a.movImm(1, width);
    a.movImm(2, pad);
    a.bl(label);
  }

  /** Resolve `%…` format argument back to its byte global. */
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

  emitGenericCall(ins) {
    const a = this.a;
    const enc = this.enc;
    const args = ins.args || [];
    const extras = Math.max(0, args.length - 8);
    const extraBytes = align(extras * 8, 16);
    if (extraBytes) a.emit(enc.subImm(31, 31, extraBytes));
    for (let i = 0; i < args.length; i++) {
      if (i < 8) {
        this.loadValue(i, args[i]);
      } else {
        this.loadValue(9, args[i]);
        this.storeSp(9, (i - 8) * 8);
      }
    }
    if (ins.calleeValue) {
      this.loadValue(9, ins.calleeValue);
      this.cfg.indirectCall(a, 9);
    } else {
      const label = runtimeLabel(ins.callee);
      // The integer printers read width/pad (and the float printer reads
      // precision) from x1/x2. Direct MIR calls such as `print(x)` bypass the
      // __println_* wrappers, so supply the same defaults here.
      if (ins.callee.startsWith('__print_')) this.setupPrintArgs(ins.callee);
      a.bl(label);
    }
    if (extraBytes) a.emit(enc.addImm(31, 31, extraBytes));
    if (ins.id) {
      if (isAggregate(ins.retType)) this.materializeAggregateReturn(ins);
      else this.storeValue(0, ins.id);
    }
  }

  /**
   * Copy an aggregate return value out of the callee's frame immediately
   * after the call. Our ABI returns a pointer to the callee's own storage;
   * without this copy the next call would overwrite the value. The temporary
   * is caller-frame storage reserved during frame layout.
   * @param {any} ins
   */
  materializeAggregateReturn(ins) {
    const a = this.a;
    const off = this.callRetOffsets.get(ins.id);
    if (off === undefined) {
      throw new MirCodegenError(`no return buffer for ${ins.id}`, this.fn);
    }
    // reg0 currently holds the address the callee returned.
    a.emit(this.enc.movReg(1, 0));
    this.frameAddr(0, off);
    a.movImm(2, Math.max(1, typeWidth(ins.retType)));
    a.bl('__memcpy');
    // __memcpy returns its destination, which is the aggregate's address.
    this.storeValue(0, ins.id);
  }

  /** Store 8 bytes at [sp + off], using a scratch register when out of range. */
  storeSp(src, off) {
    const a = this.a;
    const enc = this.enc;
    if (this.frameRange() < 0 || off <= this.frameRange()) {
      a.emit(enc.stur(src, 31, off));
      return;
    }
    a.movImm(17, off);
    a.emit(enc.addReg(17, 31, 17));
    a.emit(enc.str(src, 17, 0));
  }

  /** @param {any} term @param {any} block */
  emitTerminator(term, block) {
    const a = this.a;
    switch (term.op) {
      case 'br':
        this.emitEdgeCopies(block.label, term.target);
        a.b(this.blockLabel(term.target));
        return;
      case 'condbr': {
        this.loadValue(0, term.cond);
        const thenEdge = this.unique('edge.then');
        const elseEdge = this.unique('edge.else');
        a.cbnz(0, thenEdge);
        a.b(elseEdge);
        a.label(thenEdge);
        this.emitEdgeCopies(block.label, term.then);
        a.b(this.blockLabel(term.then));
        a.label(elseEdge);
        this.emitEdgeCopies(block.label, term.else);
        a.b(this.blockLabel(term.else));
        return;
      }
      case 'ret':
        if (term.value) this.loadValue(0, term.value);
        a.b(this.epilogueLabel());
        return;
      case 'unreachable':
        a.bl('__abort');
        a.emit(this.enc.ret());
        return;
      default:
        throw new MirCodegenError(`unsupported terminator '${term.op}'`, this.fn);
    }
  }

  /** Copy phi incoming values on the edge from `from` to `to`. */
  emitEdgeCopies(from, to) {
    const phis = this.phis.get(to);
    if (!phis) return;
    for (const phi of phis) {
      const inc = (phi.incoming || []).find((x) => x.block === from);
      if (!inc) continue;
      this.loadValue(0, inc.value);
      this.storeValue(0, phi.id);
    }
  }
}

/** @param {any} a */
function labelsAreBytesFor(a) {
  return a.bytes !== undefined;
}

/**
 * Shift `dst` left by a constant. AArch64 has a three-operand immediate form;
 * the x86 encoder shifts in place, so callers must pass `dst === src`.
 * @param {any} a @param {any} enc @param {number} dst @param {number} src
 * @param {number} sh
 */
function emitShiftLeftConst(a, enc, dst, src, sh) {
  if (enc.lslImm) a.emit(enc.lslImm(dst, src, sh));
  else a.emit(enc.shlImm(dst, sh));
}

/** MIR predicate -> target condition code. */
function icmpCond(pred) {
  return {
    eq: 0x0, ne: 0x1,
    slt: 0xb, sle: 0xd, sgt: 0xc, sge: 0xa,
    ult: 0x3, ule: 0x9, ugt: 0x8, uge: 0x2,
  }[pred];
}

/** fcmp predicate -> target condition code (NaN-free comparisons). */
function fcmpCond(pred) {
  return {
    oeq: 0x0, one: 0x1,
    olt: 0xb, ole: 0xd, ogt: 0xc, oge: 0xa,
  }[pred];
}

/** Runtime names that differ from the MIR's libc-facing spelling. */
function runtimeLabel(name) {
  if (name === 'exit') return '__exit';
  return name;
}

/** IEEE-754 bits for a double. */
function f64Bits(n) {
  const buf = Buffer.allocUnsafe(8);
  buf.writeDoubleLE(n, 0);
  return buf.readBigUInt64LE(0);
}

/**
 * Build the data segment image once text labels are final.
 * @param {any} module
 * @param {ReturnType<typeof buildLayout>} layout
 * @param {number} dataVaddr
 * @param {any} asm
 * @param {boolean} labelsAreBytes
 * @param {{relocatable?: boolean, relocations?: any[]}} [opts]
 */
function buildData(module, layout, dataVaddr, asm, labelsAreBytes, opts = {}) {
  const size = Math.max(1, layout.size);
  const buf = Buffer.alloc(size);
  const ctx = {
    dataVaddr, asm, labelsAreBytes, layout, relocs: layout.relocs,
    relocatable: !!opts.relocatable,
    relocations: opts.relocations || null,
  };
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
    writeInit(buf, off, g.type, g.init || { kind: 'zero' }, ctx);
  }
  return buf;
}

/**
 * @param {Buffer} buf @param {number} off @param {any} type @param {any} init
 * @param {{dataVaddr:number, asm:any, labelsAreBytes:boolean, layout:any,
 *   relocs:number[], relocatable?:boolean, relocations?:any[]}} ctx
 */
function writeInit(buf, off, type, init, ctx) {
  const end = off + Math.max(1, typeWidth(type));
  if (end > buf.length) return;
  switch (init.kind) {
    case 'zero':
      return;
    case 'int':
      writeInteger(buf, off, type, init.value);
      return;
    case 'float': {
      if (type.kind === 'f32') buf.writeFloatLE(Number(init.value), off);
      else buf.writeDoubleLE(Number(init.value), off);
      return;
    }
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
      if (ctx.relocatable) {
        // The link stage owns the data base; record `__data + offset` instead
        // of baking the placeholder address into the image.
        if (ctx.relocations) {
          ctx.relocations.push({
            section: 'data', offset: off, type: 'abs64',
            symbol: '__data', addend: target,
          });
        }
        return;
      }
      buf.writeBigUInt64LE(BigInt(ctx.dataVaddr + target), off);
      ctx.relocs.push(off);
      return;
    }
    case 'func': {
      if (ctx.relocatable) {
        if (ctx.relocations) {
          ctx.relocations.push({
            section: 'data', offset: off, type: 'abs64',
            symbol: init.name, addend: 0,
          });
        }
        return;
      }
      buf.writeBigUInt64LE(
        BigInt(labelAddress(ctx.asm, init.name, ctx.labelsAreBytes)), off);
      ctx.relocs.push(off);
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

/**
 * @param {Buffer} buf @param {number} off @param {any} type @param {number} value
 */
function writeInteger(buf, off, type, value) {
  const v = BigInt(value ?? 0);
  const width = type && isPtr(type) ? 8 : Math.max(1, typeWidth(type));
  if (width === 8) buf.writeBigUInt64LE(BigInt.asUintN(64, v), off);
  else if (width === 4) buf.writeUInt32LE(Number(BigInt.asUintN(32, v)), off);
  else if (width === 2) buf.writeUInt16LE(Number(BigInt.asUintN(16, v)), off);
  else buf.writeUInt8(Number(BigInt.asUintN(8, v)), off);
}
