/**
 * Code generator: C/C++/Java/Kotlin subset AST -> AArch64 machine code + data.
 *
 * Values live in x0. Binary operators use x1 for the right operand and the
 * stack (16-byte push/pop pairs) for temporaries. Locals live below x29 in the
 * frame established by the prologue. Shared frontend semantics (types,
 * overloads, templates, class layout) live in GenBase in
 * lib/lang/cppcodegen.js; this file owns instruction selection and the ABI.
 */

import {
  COND, Asm, addImm, addReg, addRegShift, andReg, asrv, bswap16, bswap32, bswap64,
  cmpImm, cmpReg, eorReg, fadd, fcmp, fdiv,
  fmovFromGpr, fmovToGpr, fmul, fneg, fsub, fcvtzs, ldpPost, ldr, ldrb, ldrPost, ldur, lslImm, lslv,
  lsrImm, lsrv, movReg, movz, mul, msub, neg, orrReg, ret, rorImm, asrImm, scvtf, sdiv, stpPre, str, strb,
  strPre, subImm,
  subReg, stur, udiv,
} from './encode.js';
import * as enc from './encode.js';
import { emitRuntime } from './runtime.js';
import { env, flag } from '../debug.js';

import {
  CompileError,
  DataPool,
  EMPTY_NAME_SET,
  F64,
  Fn,
  GenBase,
  LIBC_CALLS,
  NAME_GLOBAL_RE_CACHE,
  NAME_RE_CACHE,
  NAME_RE_CACHE_MAX,
  NUMERIC_LIMITS_MEMBERS,
  PACK_RE_CACHE,
  PAGE,
  POINTER_CMP_OPS,
  addOverloadCandidate,
  align,
  parseArenaBytes,
  bindTemplateArgs,
  buildFunctionTable,
  createGenerate,
  deepClone,
  escapeRegExpText,
  f64bits,
  finalizeOverloadGroup,
  functionGroupKey,
  functionSig,
  hasTopLevelPointerOrRef,
  isCharElemType,
  isRefType,
  isTypeCastName,
  isUnsignedCType,
  mangle,
  matchTemplatePattern,
  memberChain,
  nameGlobalRe,
  nameRe,
  isBytePointerType,
  normalizeCastType,
  normalizeRet,
  packRe,
  pointeeType,
  sameOverloadSlot,
  splitTypeArgs,
  stripRefType,
  substInjectedClassName,
  substType,
  substTypes,
  symbolName,
  templateArgFromPattern,
  templatePatternScore,
  templateUses,
  typeOfName,
} from '../lang/cppcodegen.js';

export { CompileError };

class Gen extends GenBase {
  /**
   * @param {{
   *   base: number, dataVaddr: number,
   *   fns: Map<string, any>, retTypes: Map<string, string>,
   *   fnGroups: Map<string, any>,
   *   entryName: string, entry: any, pool: DataPool,
   * }} cfg
   */
  constructor(cfg) {
    super();
    this.enc = enc;
    this.base = cfg.base;
    this.dataVaddr = cfg.dataVaddr;
    this.uefi = !!cfg.uefi;
    this.fns = cfg.fns;
    this.retTypes = cfg.retTypes;
    this.fnGroups = cfg.fnGroups || new Map();
    this.entryName = cfg.entryName;
    this.entry = cfg.entry;
    this.pool = cfg.pool;
    this.a = new Asm(cfg.base);
    this.strict = cfg.strict !== false;
    // Template specializations are shared across the measuring and emitting
    // passes so a second pass reuses the bodies registered by the first
    // instead of minting duplicate copies of every instantiation.
    this.fnSpecializations = cfg.fnSpecializations || new Map();
    // Shared by the measuring and emitting passes so lambda labels never
    // collide when one is registered while emitting.
    this.lambdaState = cfg.lambdaState || { seq: 0 };
    /** @type {Fn|null} */
    this.fn = null;
    this.labelSeq = 0;
    /** @type {((msg: string) => void) | null} */
    this.report = cfg.report || null;
    /** @type {Map<string, {name:string, type:string}[]>} */
    this.classFields = new Map();
    /** @type {Map<string, {name:string, off:number, type:string, decl:any, cls:string|null}>} */
    this.globals = new Map();
    /** @type {{name:string, off:number, type:string, decl:any, cls:string|null}[]} */
    this.globalOrder = [];
    /** @type {{name: string, reason: string}[]} */
    this.stubbed = [];
    /** @type {Set<string>} */
    this.stubNames = new Set();
    // Expression type inference is recursive and a left-nested operator chain
    // (`+1 +1 +1 ...`) otherwise re-analyses every prefix exponentially.
    // Results are stable for the duration of one function's emission, so cache
    // them per function node.
    /** @type {WeakMap<object, WeakMap<object, string>>} */
    this.exprTypeCache = new WeakMap();
    // Overload ranking asks for the same argument descriptors repeatedly; on a
    // big program the uncached recursive walk is exponential.
    /** @type {WeakMap<object, WeakMap<object, any>>} */
    this.exprDescCache = new WeakMap();
    // Bare method name -> owner-qualified candidates. Scanning the whole
    // function table for every unresolved call is quadratic on Node-scale
    // inputs (tens of thousands of functions).
    /** @type {Map<string, any[]> | null} */
    this.methodNameIndex = null;
    /** @type {Map<string, any[]>} */
    this.findMethodCache = new Map();
  }

  emitGlobalInit() {
    if (!this.globalOrder.length) return;
    const a = this.a;
    const fn = new Fn({ name: '__global_init', owner: null });
    this.fn = fn;
    a.label('__global_init');
    a.emit(stpPre(29, 30, 31, -16));
    a.emit(addImm(29, 31, 0));
    const frameAt = a.words.length;
    a.emit(subImm(31, 31, 0));

    for (const g of this.globalOrder) {
      const d = g.decl;
      if (g.cls) {
        // Class-typed global: allocate an instance and run its constructor.
        if (d.init && d.init.kind === 'call' && d.init.isNew) {
          this.emitAllocAndCtor(g.cls, d.init.args || [], fn);
        } else if (d.init && d.init.kind === 'arrayinit') {
          this.emitAggregateInit({ type: g.cls, args: d.init.elems || d.init.items || [] }, fn);
        } else {
          this.emitAllocAndCtor(g.cls, [], fn);
        }
      } else if (d.isArray) {
        this.emitArrayDecl(d, fn);
      } else if (d.init) {
        const t = this.exprType(d.init, fn);
        this.expr(d.init, fn);
        if (t === 'string') g.type = 'string';
        else if (g.type === 'float') this.coerce(t, 'float');
        else this.coerce(t, 'int');
      } else {
        continue; // zeroed by mmap
      }
      this.storeGlobal(g);
    }

    a.emit(addImm(31, 29, 0));
    a.emit(ldpPost(29, 30, 31, 16));
    a.emit(ret());
    const frame = align(8 * Math.max(1, fn.slotCount), 16);
    // ADD/SUB-immediate encodes only 12 bits, so a global initialiser with many
    // temporaries needs the same chunked frame establishment as a function
    // prologue. `insert` shifts labels/fixups so the layout stays consistent.
    if (frame > (1 << 20)) {
      throw new CompileError(`__global_init: frame too large (${frame} bytes)`, null);
    }
    const chunks = Math.max(1, Math.ceil(frame / 4080));
    if (chunks > 1) a.insert(frameAt + 1, chunks - 1);
    let left = frame;
    for (let i = 0; i < chunks; i++) {
      const take = Math.min(4080, left);
      a.words[frameAt + i] = subImm(31, 31, take);
      left -= take;
    }
    this.fn = null;
  }

  /**
   * Call `className`'s constructor with `this` in x0 and `args` in x1..,
   * assuming the object pointer is currently in x0. Restores the object
   * pointer into x0 afterwards so callers can keep using it.
   * @param {string} className @param {any[]} args @param {Fn} fn
   */
  emitCallCtor(className, args, fn, ctorOverride = null) {
    if (!className) return;
    const ctorName = ctorOverride
      ? (ctorOverride.symbol || symbolName(ctorOverride.owner, ctorOverride.name))
      : this.resolveCtorSymbol(className, args, fn);
    if (!ctorName) return;
    const a = this.a;
    // Park the object pointer in a local slot so argument marshalling (which
    // may itself call functions and spill) cannot clobber it.
    const slotName = `__this${this.labelSeq++}`;
    const slot = fn.alloc(slotName, 'int');
    this.sturLocal(0, slot);
    const ctor = ctorOverride || this.fns.get(ctorName);
    this.emitArgs(args || [], ctor && ctor.params, fn,
      { kind: 'var', name: slotName });
    a.bl(ctorName);
    this.emitStackCleanup();
    this.ldLocal(0, slot);       // x0 = object pointer
  }

  /**
   * Allocate a new instance of `className`, install its vtable pointer and run
   * its constructor. Leaves the object pointer in x0.
   * @param {string} className @param {any[]} args @param {Fn} fn
   */
  emitAllocAndCtor(className, args, fn, ctorOverride = null) {
    const a = this.a;
    className = this.resolveClassType(className) || className;
    // C++ implicitly declares a copy constructor. When a class has no
    // user-provided constructor that accepts the single argument, treat
    // `new T(v)` (v already of type T) as a copy construction.
    if (!ctorOverride && args && args.length === 1 &&
        this.isClassValueExpr(args[0], fn) &&
        this.objectClass(args[0], fn) === className &&
        !this.resolveCtorSymbol(className, args, fn)) {
      this.expr(args[0], fn);
      const src = fn.alloc(`__copysrc${this.labelSeq++}`, 'int');
      this.sturLocal(0, src);
      this.emitAllocateInstance(className, fn);
      const dst = fn.alloc(`__copydst${this.labelSeq++}`, 'int');
      this.sturLocal(0, dst);
      this.emitDeepCopyInto(className, dst, src, fn);
      this.ldLocal(0, dst);
      return;
    }
    a.movImm(0, this.instanceSize(className));
    a.bl('__malloc');
    this.emitVtableInit(className);
    // Class-valued fields are inline objects in C++; this backend represents
    // them as pointers, so allocate a default instance for each one first.
    this.emitInitClassFields(className, fn);
    this.emitInitMemberArrays(className, fn);
    this.emitCallCtor(className, args, fn, ctorOverride);
  }

  /**
   * Allocate default storage for fixed-size member arrays of `className`,
   * storing the array pointer in its field slot. Object pointer in x0 on entry
   * and exit. Primitive/pointer element arrays need no further initialisation;
   * arrays of class instances get their nested class-valued fields allocated.
   * @param {string} className @param {Fn} fn
   */
  emitInitMemberArrays(className, fn) {
    const a = this.a;
    const fields = (this.classFields.get(className) || []).filter((f) => f.isArray);
    if (!fields.length) return;
    const objSlot = fn.alloc(`__aobj${this.labelSeq++}`, 'int');
    this.sturLocal(0, objSlot);
    for (const f of fields) {
      const shape = this.memberArrayShape(f, className);
      const off = this.classFieldOffset(className, f.name);
      a.movImm(0, shape.total * shape.elemSize + shape.elemSize);
      a.bl('__malloc');
      const arrSlot = fn.alloc(`__arr${this.labelSeq++}`, 'int');
      this.sturLocal(0, arrSlot);
      if (!shape.elemClass) {
        // Zero the array, then apply a brace/string initialiser to its
        // leading elements (`bool enabled_[N] = {false};`).
        const isChar = this.isCharElemDecl(f.rawType || f.type);
        const ew = this.elemStorageWidth(f.rawType || f.type);
        this.ldLocal(0, arrSlot);
        a.movImm(2, 0);
        for (let i = 0; i < shape.count; i++) {
          if (isChar) a.emit(strb(2, 0, i));
          else this.emitElemStore(2, 0, i * shape.elemSize, ew);
        }
        const init = f.init;
        if (init && init.kind === 'str' && isChar) {
          const bytes = [...String(init.value || '')];
          this.ldLocal(0, arrSlot);
          for (let i = 0; i < bytes.length && i < shape.count; i++) {
            a.movImm(2, bytes[i].codePointAt(0));
            a.emit(strb(2, 0, i));
          }
        } else if (init && init.kind === 'arrayinit') {
          const items = init.elems || init.items || [];
          for (let i = 0; i < items.length && i < shape.count; i++) {
            if (items[i] && items[i].kind === 'arrayinit') continue;
            this.expr(items[i], fn);
            this.truncToType(f.rawType || f.type);
            this.ldLocal(1, arrSlot);
            if (isChar) a.emit(strb(0, 1, i));
            else this.emitElemStore(0, 1, i * shape.elemSize, ew);
          }
        }
      }
      if (shape.elemClass) {
        for (let i = 0; i < shape.count; i++) {
          this.ldLocal(0, arrSlot);
          if (i > 0) a.emit(addImm(0, 0, i * shape.elemSize));
          this.emitVtableInit(shape.elemClass);
          this.emitInitClassFields(shape.elemClass, fn);
          this.emitInitMemberArrays(shape.elemClass, fn);
          if (this.classHasUserCtor(shape.elemClass)) {
            this.emitCallCtor(shape.elemClass, [], fn);
          }
        }
      }
      this.ldLocal(0, objSlot);
      this.ldLocal(1, arrSlot);
      a.emit(str(1, 0, off));
    }
    this.ldLocal(0, objSlot);
  }

  /**
   * Allocate default child objects for every class-valued field of `className`
   * and store their pointers in the parent. Object pointer in x0 on entry and
   * exit.
   * @param {string} className @param {Fn} fn
   */
  emitInitClassFields(className, fn) {
    const a = this.a;
    const fields = this.classValueFields(className);
    if (!fields.length) return;
    // A class-valued field chain must be finite. Guard against a bad layout
    // resolution that makes a class contain itself (directly or indirectly).
    this._initDepth = (this._initDepth || 0) + 1;
    if (this._initDepth > 64) {
      this._initDepth--;
      const chain = this.classValueFields(className)
        .map((f) => `${f.name}:${f.type}`).join(', ');
      throw new CompileError(
        `recursive class-valued field while initialising ${className} [${chain}]`);
    }
    try {
      const objSlot = fn.alloc(`__obj${this.labelSeq++}`, 'int');
      this.sturLocal(0, objSlot);
      for (const f of fields) {
        this.ldLocal(0, objSlot);
        a.emit(strPre(0, 31, -16));         // preserve parent across allocation
        this.emitAllocAndCtor(this.valueClassName(f.type), [], fn);
        a.emit(ldrPost(1, 31, 16));         // x1 = parent
        a.emit(str(0, 1, this.classFieldOffset(className, f.name)));
      }
      this.ldLocal(0, objSlot);
    } finally {
      this._initDepth--;
    }
  }

  /**
   * Copy a class value from the object pointer held in `srcSlot` into the
   * object pointer held in `dstSlot`. Scalar words are copied; class-valued
   * fields recurse so nested objects are copied by value rather than aliased.
   * @param {string} className @param {number} dstSlot @param {number} srcSlot @param {Fn} fn
   */
  emitDeepCopyInto(className, dstSlot, srcSlot, fn) {
    const a = this.a;
    const fields = this.classFields.get(className) || [];
    /** @type {Set<number>} */
    const classOffsets = new Set();
    for (const f of fields) {
      if (!f.isArray && this.valueClassName(f.type)) classOffsets.add(this.classFieldOffset(className, f.name));
    }
    const words = Math.ceil(this.instanceSize(className) / 8);
    this.ldLocal(0, dstSlot);
    this.ldLocal(1, srcSlot);
    for (let i = 0; i < words; i++) {
      if (classOffsets.has(i * 8)) continue;
      a.emit(ldr(2, 1, i * 8));
      a.emit(str(2, 0, i * 8));
    }
    for (const f of fields) {
      if (f.isArray) {
        const shape = this.memberArrayShape(f);
        const off = this.classFieldOffset(className, f.name);
        // Allocate fresh storage and copy every element, exactly like C++
        // copies an array member (pointer elements stay shallow pointers).
        a.movImm(0, shape.count * shape.elemSize + shape.elemSize);
        a.bl('__malloc');
        const da = fn.alloc(`__da${this.labelSeq++}`, 'int');
        this.sturLocal(0, da);
        this.ldLocal(1, srcSlot);
        const sa = fn.alloc(`__sa${this.labelSeq++}`, 'int');
        a.emit(ldr(1, 1, off));
        this.sturLocal(1, sa);
        this.ldLocal(2, dstSlot);
        this.ldLocal(0, da);
        a.emit(str(0, 2, off));
        if (shape.elemClass) {
          for (let i = 0; i < shape.count; i++) {
            this.ldLocal(0, da);
            if (i > 0) a.emit(addImm(0, 0, i * shape.elemSize));
            const ds = fn.alloc(`__dc${this.labelSeq++}`, 'int');
            this.sturLocal(0, ds);
            this.ldLocal(1, sa);
            if (i > 0) a.emit(addImm(1, 1, i * shape.elemSize));
            const ss = fn.alloc(`__sc${this.labelSeq++}`, 'int');
            this.sturLocal(1, ss);
            this.emitDeepCopyInto(shape.elemClass, ds, ss, fn);
          }
        } else {
          this.ldLocal(0, da);
          this.ldLocal(1, sa);
          for (let i = 0; i < shape.count; i++) {
            a.emit(ldr(2, 1, i * 8));
            a.emit(str(2, 0, i * 8));
          }
        }
        continue;
      }
      const cls = this.valueClassName(f.type);
      if (!cls) continue;
      const off = this.classFieldOffset(className, f.name);
      this.ldLocal(0, dstSlot);
      a.emit(ldr(0, 0, off));
      const ds = fn.alloc(`__dc${this.labelSeq++}`, 'int');
      this.sturLocal(0, ds);
      this.ldLocal(1, srcSlot);
      a.emit(ldr(1, 1, off));
      const ss = fn.alloc(`__sc${this.labelSeq++}`, 'int');
      this.sturLocal(1, ss);
      this.emitDeepCopyInto(cls, ds, ss, fn);
    }
  }

  run(program) {
    const a = this.a;
    this.program = program;
    this.macros = program.macros instanceof Set ? program.macros : new Set(program.macros || []);
    this.globalTypeAliases = program.typeAliases instanceof Map
      ? program.typeAliases : new Map(Object.entries(program.typeAliases || {}));
    this.templateAliases = program.templateAliases instanceof Map
      ? program.templateAliases
      : new Map(Object.entries(program.templateAliases || {}));
    this.fnPtrTypes = program.fnPtrTypes instanceof Set
      ? program.fnPtrTypes : new Set(program.fnPtrTypes || []);

    // Layout must be known before globals are sized/initialised and before any
    // code that references fields or vtables is emitted. The shared
    // `buildClassLayout` ends with the method-index rebuild.
    this.buildClassLayout(program);

    // Allocate static handler stack in data segment (256 bytes = 16 nested handlers)
    const handlerStackOffset = this.pool.scratch(256);

    // Reserve vtable storage up front: global initialisers can construct
    // polymorphic objects and need the vtable offsets to already exist.
    this.vtableOffsets = new Map();
    if (this.vtableInfo) {
      for (const [className, info] of this.vtableInfo) {
        if (!info.hasVtable) continue;
        const vtableOffset = this.pool.scratch(info.methods.length * 8);
        this.vtableOffsets.set(className, vtableOffset);
      }
    }

    // Reserve storage for every global variable.
    this.setupGlobals(program);

    // Bump-heap metadata {bump, end}: two file-backed words the ELF writer
    // patches with the BSS-tail arena base/limit, so __malloc needs no mmap
    // until the arena is exhausted. MSR_ARENA=0 disables the arena.
    const arena = env('ARENA');
    const arenaBytes = arena ? parseArenaBytes(arena) : (1 << 20);
    this.heapMetaOff = this.pool.scratch(16);
    const heapMetaAddr = this.dataVaddr + this.heapMetaOff;
    this.heapBytes = Math.max(0, arenaBytes | 0);

    // Exact-size free-list bucket heads (1024 words = 8 KiB): __free pushes
    // whole blocks here, __malloc pops them for matching rounded sizes, so
    // churned memory is reused instead of growing the arena forever.
    // MSR_NO_FREELIST=1 keeps the arena-only behavior. File-backed zeros,
    // so no initializer is needed.
    let freeAddr;
    if (this.heapBytes > 0 && !flag('NO_FREELIST')) {
      this.freeOff = this.pool.scratch(8192);
      freeAddr = this.dataVaddr + this.freeOff;
    }

    let uefiCfg;
    if (this.uefi) {
      this.imageHandleOff = this.pool.scratch(8);
      this.systemTableOff = this.pool.scratch(8);
      uefiCfg = {
        imageHandleAddr: this.dataVaddr + this.imageHandleOff,
        systemTableAddr: this.dataVaddr + this.systemTableOff,
      };
    }

    // Emit runtime first so __malloc is available.
    emitRuntime(a, undefined, heapMetaAddr, freeAddr,
      uefiCfg ? { uefi: true, ...uefiCfg } : undefined);

    // Run global constructors/initialisers before main.
    this.emitGlobalInit();

    // Entry stub - record its offset
    const startOffset = a.words.length;
    a.label('__start');

    // Set up stack frame for __start
    a.emit(stpPre(29, 30, 31, -16));
    a.emit(addImm(29, 31, 0));

    if (this.uefi) {
      // AAPCS64 firmware entry: x0 = ImageHandle, x1 = SystemTable. Save both
      // before global constructors can clobber them.
      a.addr(9, uefiCfg.imageHandleAddr);
      a.emit(str(0, 9, 0));
      a.addr(9, uefiCfg.systemTableAddr);
      a.emit(str(1, 9, 0));
    }

    // Initialize exception state
    a.emit(movz(28, 0));  // x28 = no exception

    // Load handler stack BASE address into x27 (stack grows upward)
    // handler stack is at dataVaddr + handlerStackOffset
    const handlerStackAddr = this.dataVaddr + handlerStackOffset;
    a.addr(27, handlerStackAddr);
    // x27 now points to the base of the handler stack (empty stack)

    if (this.globalOrder.length) a.bl('__global_init');

    const entryMangled = this.entry.symbol || symbolName(this.entry.owner, this.entry.name);
    if (this.uefi) {
      a.addr(0, uefiCfg.imageHandleAddr);
      a.emit(ldr(0, 0, 0));
      a.addr(1, uefiCfg.systemTableAddr);
      a.emit(ldr(1, 1, 0));
      a.bl(entryMangled);
      if (this.retTypes.get(entryMangled) === 'void') a.movImm(0, 0);
      a.emit(addImm(31, 29, 0));
      a.emit(ldpPost(29, 30, 31, 16));
      a.emit(ret());
    } else {
      a.bl(entryMangled);
      if (this.retTypes.get(entryMangled) === 'void') a.movImm(0, 0);
      a.bl('__exit');
    }

    // Store the start offset for later use
    this.startOffset = startOffset;

    const emitted = new Set();
    let emittedCount = 0;
    const tEmit = Date.now();
    const totalToEmit = [...this.fns.values()].filter(
      (f) => !f.synthetic && !(f.templateParams && f.templateParams.length)).length;
    for (const f of this.fns.values()) {
      if (f.synthetic || emitted.has(f)) continue;
      // Function templates have no concrete types yet; they are emitted on
      // demand as specializations when a call site infers their arguments.
      if (f.templateParams && f.templateParams.length) continue;
      emitted.add(f);
      emittedCount++;
      if (this.report && (emittedCount % 500 === 0 || emittedCount === totalToEmit)) {
        this.report(`codegen: emitted ${emittedCount}/${totalToEmit} functions, ` +
          `${Date.now() - tEmit} ms`);
      }
      const wordStart = a.words.length;
      const fixStart = a.fixups.length;
      try {
        this.emitFunction(f);
      } catch (e) {
        // Strict mode refuses to replace a function body with `return 0`.
        // Permissive mode keeps the old best-effort behavior for experiments.
        if (!(e instanceof CompileError) || !this.program || this.program.lang !== 'cpp' || this.strict) throw e;
        a.words.length = wordStart;
        a.fixups.length = fixStart;
        const fname = f.symbol || symbolName(f.owner, f.name);
        a.labels.set(fname, a.words.length);
        this.emitStubFunction();
        this.stubbed.push({ name: fname, reason: e.message });
      }
    }

    // Now patch vtable entries with actual function addresses
    this.patchVtables();
  }

  // --- statements ----------------------------------------------------------

  /**
   * @param {any} s
   * @param {Fn} fn
   */
  assign(s, fn) {
    const v = this.resolveAssignment(s, fn);
    if (!v) return;
    const a = this.a;
    const base = -8 * (v.slot + 1);
    if (v.isRef) {
      this.assignToRef(s, fn, v);
      return;
    }

    if (s.op === '=') {
      const copyClass = v.class && !v.elemClass && this.objectClass(s.value, fn) &&
        !(s.value.kind === 'new' || s.value.kind === 'newarray' || s.value.kind === 'arrayinit');
      if (copyClass) {
        this.emitCopyIntoSlot(v.class, v.slot, s.value, fn);
        return;
      }
      this.expr(s.value, fn);
      const t = this.exprType(s.value, fn);
      if (v.type === 'float') this.coerce(t, 'float');
      else if (t === 'float') this.coerce(t, 'int');
      else if (v.type === 'string' || (t === 'string' && v.type !== 'ptr')) v.type = t;
      this.sturLocal(0, v.slot);
      return;
    }

    if (s.op === '++' || s.op === '--') {
      this.ldLocal(0, v.slot);
      if (v.type === 'float') {
        a.emit(fmovFromGpr(0, 0));
        a.movImm(1, f64bits(1));
        a.emit(fmovFromGpr(1, 1));
        if (s.op === '--') a.emit(fsub(0, 0, 1));
        else a.emit(fadd(0, 0, 1));
        a.emit(fmovToGpr(0, 0));
      } else {
        const step = this.incrementStep(v);
        if (s.op === '--') a.emit(subImm(0, 0, step));
        else a.emit(addImm(0, 0, step));
      }
      this.sturLocal(0, v.slot);
      return;
    }

    const op = s.op.slice(0, -1);
    if (v.type === 'float') {
      const vt = this.exprType(s.value, fn);
      this.ldLocal(0, v.slot);
      a.emit(strPre(0, 31, -16));
      this.expr(s.value, fn);
      this.coerce(vt, 'float');
      a.emit(movReg(1, 0));
      a.emit(ldrPost(0, 31, 16));
      a.emit(fmovFromGpr(0, 0));
      a.emit(fmovFromGpr(1, 1));
      if (op === '+') a.emit(fadd(0, 0, 1));
      else if (op === '-') a.emit(fsub(0, 0, 1));
      else if (op === '*') a.emit(fmul(0, 0, 1));
      else if (op === '/') a.emit(fdiv(0, 0, 1));
      else throw new CompileError(`'${s.op}' on a floating point value is not supported`, s);
      a.emit(fmovToGpr(0, 0));
      this.sturLocal(0, v.slot);
      return;
    }
    if (v.type === 'string') {
      // `char*` word arithmetic (`p += 1` in C): the word *is* the address; the
      // char element size is 1, so no scaling.
      if (op === '+' || op === '-') {
        this.ldLocal(0, v.slot);
        a.emit(strPre(0, 31, -16));
        this.expr(s.value, fn);
        a.emit(movReg(1, 0));
        a.emit(ldrPost(0, 31, 16));
        this.arith(op, s);
        this.sturLocal(0, v.slot);
        return;
      }
      throw new CompileError(`'${s.op}' on a string is not supported`, s);
    }
    this.ldLocal(0, v.slot);
    a.emit(strPre(0, 31, -16));
    this.expr(s.value, fn);
    a.emit(movReg(1, 0));
    a.emit(ldrPost(0, 31, 16));
    if ((v.type === 'ptr' || v.elemClass) && (op === '+' || op === '-')) {
      a.movImm(2, this.incrementStep(v));
      a.emit(mul(1, 1, 2));
    }
    this.arith(op, s);
    this.sturLocal(0, v.slot);
  }  /**
   * Address of a struct-valued member, allocating the child object the first
   * time it is used (C code may write `parent.child.field` after allocating
   * the parent with a raw allocator).
   * @param {any} e @param {Fn} fn
   */
  ensureMemberObjectAddress(e, fn) {
    const a = this.a;
    const cls = this.objectClass(e.object, fn);
    const raw = cls ? this.classFieldRawType(cls, e.name) : null;
    const child = raw ? this.valueClassName(raw) : null;
    const off = cls ? this.classFieldOffset(cls, e.name) : -1;
    if (!child || off < 0) { this.expr(e, fn); return; }
    this.objectAddress(e.object, fn);
    if (off > 0) a.emit(addImm(0, 0, off));
    const slot = fn.alloc(`__moff${this.labelSeq++}`, 'ptr');
    this.sturLocal(0, slot);
    a.emit(ldr(0, 0, 0));
    const have = this.label('mhave');
    a.emit(cmpImm(0, 0));
    a.bcond(COND.NE, have);
    this.emitAllocAndCtor(child, [], fn);
    this.ldLocal(1, slot);
    a.emit(str(0, 1, 0));
    a.label(have);
  }

  /**
   * Infer the class name of an object expression (used for field lookup).
   * @param {any} e @param {Fn} fn
   * @returns {string|null}
   */
  objectClass(e, fn) {
    if (!e) return null;
    if (e.kind === 'new' && e.type) return e.type;
    if (e.kind === 'var') {
      const v = fn.lookup(e.name);
      if (v && v.class) return v.class;
      if (v && v.elemClass) return v.elemClass;
      // A local/parameter declared with an alias or namespace-qualified class
      // spelling (`std::string`, `ExternalPointerTagRange`) is a class value.
      if (v && (v.rawType || v.type)) {
        const resolved = this.resolveClassType(v.rawType || v.type);
        if (resolved) return resolved;
        // A pointer typedef (`gz_statep` -> `gz_state *`): `ptr->field` needs
        // the pointee class, which `resolveClassType` does not expand to.
        const pointee = this.pointerClassName(v.rawType || v.type);
        if (pointee) return pointee;
      }
      const g = this.globals.get(e.name);
      if (g && g.cls) return g.cls;
      if (g && g.elemClass) return g.elemClass;
      if (g && g.decl && g.decl.type) {
        const pointee = this.pointerClassName(g.decl.type);
        if (pointee) return pointee;
      }
      // `this` inside a method refers to the owner class.
      if (e.name === 'this' && fn.owner) return fn.owner;
      // Bare field inside a method: `q` means `this->q`, whose class may be the
      // class value itself or the pointee of a pointer field.
      if (fn.owner) {
        const raw = this.classFieldRawType(fn.owner, e.name);
        if (raw) return this.pointerClassName(raw) || this.valueClassName(raw);
      }
      // A bare type alias used as a qualifier: `PlatformSmiTagging::SmiToInt`.
      // Namespace bodies are flattened, so class-template aliases look like
      // ordinary identifiers at the call site.
      if (fn.typeAliases && fn.typeAliases.has(e.name)) {
        const target = fn.typeAliases.get(e.name);
        const aliasClass = this.resolveClassType(target) ||
          this.resolveClassType(String(target).replace(/^.*::/, ''));
        if (aliasClass) return aliasClass;
      }
      const typeClass = this.resolveClassType(e.name);
      if (typeClass) return typeClass;
      return null;
    }
    if (e.kind === 'index') return this.pointerClassOf(e.object, fn);
    if (e.kind === 'unary' && e.op === '*') {
      // `*this` is the owner object even though the synthetic `this`
      // parameter is typed as a bare pointer.
      if (e.operand && e.operand.kind === 'var' && e.operand.name === 'this' &&
          fn.owner) return fn.owner;
      const pc = this.pointerClassOf(e.operand, fn);
      if (pc) return pc;
      // `*smart_ptr` uses the class's user-defined operator*.
      const cls = this.objectClass(e.operand, fn);
      if (cls && this.isClassValueExpr(e.operand, fn)) {
        const op = this.findMethodCandidates(cls, 'operator*')[0];
        if (op) {
          const rt = String(op.retType || '').replace(/[&*]/g, '').trim();
          return this.classTypeName(rt);
        }
      }
      return null;
    }
    if (e.kind === 'binary') {
      // A class-valued operator result (`V c = a + b`) carries the class of
      // its declared return type, so copy-initialisation deep-copies it.
      const overload = this.resolveOperatorOverload(e.op, e.left, e.right, fn);
      if (overload) {
        const cls = this.classTypeName(overload.target.retType || 'int');
        if (cls) return cls;
      }
      if (e.op === '+' || e.op === '-') {
        const lt = this.exprType(e.left, fn);
        const rt = this.exprType(e.right, fn);
        if (lt === 'ptr') return this.pointerClassOf(e.left, fn);
        if (rt === 'ptr') return this.pointerClassOf(e.right, fn);
      }
      return null;
    }
    if (e.kind === 'cast') return this.pointerClassName(e.type);
    if (e.kind === 'newarray') return this.classOfType(e.type);
    if (e.kind === 'member') {
      const cls = this.objectClass(e.object, fn);
      const raw = cls ? this.classFieldRawType(cls, e.name) : null;
      if (raw) return this.pointerClassName(raw) || this.valueClassName(raw);
      // `std::nullopt`: namespace bodies are flattened, so the qualified
      // spelling is a member expression over the namespace name.
      if (this.isNamespaceQualifier(e.object, fn)) {
        const g = this.globals.get(e.name);
        if (g && g.cls) return g.cls;
        if (g && g.elemClass) return g.elemClass;
      }
      return null;
    }
    if (e.kind === 'call') {
      // Calls may return a class value or a pointer to one; both yield the
      // class whose members/fields can be resolved on the result. A reference
      // return names the referent class.
      const raw0 = this.callReturnRaw(e, fn);
      if (!raw0) return null;
      const raw = isRefType(raw0) ? stripRefType(raw0) : raw0;
      return this.pointerClassName(raw) || this.valueClassName(raw);
    }
    return null;
  }

  // --- expressions ---------------------------------------------------------

  /**
   * Emit an expression; result in x0.
   * @param {any} e @param {Fn} fn
   * @returns {'int'|'string'}
   */
  expr(e, fn) {
    const a = this.a;
    switch (e.kind) {
      case 'num':
        if (e.float) {
          a.movImm(0, f64bits(e.value));
          return 'float';
        }
        // 64-bit literals keep an exact BigInt alongside their rounded
        // Number; emitting the BigInt avoids `0xffffffffffffffff` becoming
        // 2^64 and wrapping to zero in the immediate encoder.
        a.movImm(0, e.big !== undefined ? e.big : e.value);
        return 'int';
      case 'str': {
        const off = this.str(e.value);
        a.addr(0, this.dataVaddr + off);
        return 'string';
      }
      case 'var': {
        const v = fn.lookup(e.name);
        if (v) {
          if (v.isRef) {
            // The slot holds the referent address. Object references read as
            // that address; scalar/pointer references load through it. An
            // integer referent reads its narrow C width (`int& x` over a
            // 4-byte array); everything else is one word.
            this.ldLocal(0, v.slot);
            if (!v.class) {
              this.emitElemLoad(0, 0, 0, this.elemStorageWidth(v.refValueType || v.type));
            }
            return v.class ? 'int' : (v.refValueType || 'int');
          }
          this.ldLocal(0, v.slot);
          return v.type;
        }
        const g = this.globals.get(e.name);
        if (g) {
          this.loadGlobal(g);
          return g.type;
        }
        // Bare field access inside a method: `x` means `this->x`.
        if (fn.owner) {
          const off = this.classFieldOffset(fn.owner, e.name);
          if (off >= 0) return this.fieldRead(fn, e.name, off, fn.owner);
          // Bare static member access inside any method (static methods have
          // no `this`, so it must come from global storage).
          const stat = this.staticMemberFor(fn.owner, e.name);
          if (stat) {
            const g = this.globals.get(stat.key);
            if (!g) throw new CompileError(`static member '${fn.owner}::${e.name}' has no storage`, e);
            this.loadGlobal(g);
            return g.type;
          }
        }
        if (this.enumValues && this.enumValues.has(e.name)) {
          a.movImm(0, this.enumValues.get(e.name));
          return 'int';
        }
        // A free function name used as a value (`int (*f)() = add`) yields its
        // address, which the backend resolves as an absolute fixup.
        if (this.isCpp()) {
          const cands = this.candidatesFor(null, e.name);
          if (cands.length) {
            const target = cands.find(
              (c) => !(c.templateParams && c.templateParams.length)) || cands[0];
            a.addr(0, target.symbol || symbolName(target.owner, target.name));
            return 'ptr';
          }
        }
        // Unresolved names cannot be given a value: strict mode fails instead
        // of pretending they are zero.
        if (this.isCpp() && !this.strict) { a.movImm(0, 0); return 'int'; }
        throw new CompileError(`unknown variable '${e.name}'`, e);
      }
      case 'sizeof': {
        const op = e.operand;
        let n = 8;
        const typeText = e.typeText || (op && op.kind === 'var' ? op.name : null);
        if (typeText) {
          const v = fn.lookup(typeText);
          const g = this.globals.get(typeText);
          // A typedef of a scalar (`typedef unsigned char byte_t`) must keep
          // its narrow width when `sizeof` names it.
          const spelling = this.declarationSpelling(String(typeText));
          const base = this.baseTypeName(spelling);
          const storage = this.arrayStorageSize((g && g.decl) || null);
          if (v && v.isArray && v.arrayLen) {
            n = v.arrayLen * (v.elemClass ? this.instanceSize(v.elemClass)
              : (v.elemSize != null ? v.elemSize
                : this.elemStorageWidth(v.rawType || v.elemType || v.type)));
          } else if (storage !== null) {
            n = storage;
          } else if (v && v.class) {
            n = this.instanceSize(v.class);
          } else if (spelling.includes('*') || spelling.includes('&') ||
                     spelling.endsWith(']')) {
            n = 8;
          } else if (this.classFields.has(base)) {
            n = this.instanceSize(base);
          } else if (v || g) {
            // A plain scalar variable: `sizeof(int)` is 4 now, not a word.
            const raw = (v && (v.rawType || v.type)) ||
              (g && g.decl && (g.decl.rawType || g.decl.type)) || null;
            n = raw ? this.elemStorageWidth(raw) : 8;
          }
        }
        a.movImm(0, n);
        return 'int';
      }
      case 'builtin': {
        const name = String(e.name || '');
        const args = e.args || [];
        const one = () => {
          if (args.length !== 1) {
            throw new CompileError(`${name} takes one argument`, e);
          }
          this.expr(args[0], fn);
        };
        const call = (label) => {
          this.emitArgs(args, [], fn);
          a.bl(label);
          this.emitStackCleanup();
          return 'int';
        };
        switch (name) {
          case '__builtin_bswap64': one(); a.emit(bswap64(0)); return 'int';
          case '__builtin_bswap32': one(); a.emit(bswap32(0)); return 'int';
          case '__builtin_bswap16': one(); a.emit(bswap16(0)); return 'int';
          case '__builtin_expect':
          case '__builtin_expect_with_probability':
            if (!args.length) throw new CompileError(`${name} needs an argument`, e);
            return this.expr(args[0], fn);
          case '__builtin_constant_p':
            a.movImm(0, 0);
            return 'int';
          case '__builtin_trap':
            a.movImm(0, 1);
            a.bl('__exit');
            a.movImm(0, 0);
            return 'int';
          case '__builtin_memcpy': return call('__memcpy');
          case '__builtin_memmove': return call('__memmove');
          case '__builtin_memset': return call('__memset');
          case '__builtin_memcmp': return call('__memcmp');
          case '__builtin_strlen': return call('__strlen');
          default:
            if (this.strict) {
              throw new CompileError(`builtin '${name}' is not implemented`, e);
            }
            a.movImm(0, 0);
            return 'int';
        }
      }
      case 'asm':
        if (this.strict) throw new CompileError('inline asm is not supported', e);
        a.movImm(0, 0);
        return 'int';
      case 'opaque':
        if (this.strict) throw new CompileError(`unparseable token '${e.token}'`, e);
        a.movImm(0, 0);
        return 'int';
      case 'binary':
        return this.binary(e, fn);
      case 'unary': {
        if (e.op === '&') {
          this.addrOf(e.operand, fn);
          return 'ptr';
        }
        if (e.op === '*') {
          const dref = this.classDeref(e.operand, fn);
          if (dref !== null) return dref;
          // `*fp` where `fp` is a function pointer is the function designator
          // itself; there is no memory at the function address to load.
          if (this.isFnPtrExpr(e.operand, fn)) {
            this.expr(e.operand, fn);
            return 'ptr';
          }
          const et = this.elementTypeOf(e.operand, fn);
          const dsz = this.elementSizeOf(e.operand, fn);
          this.expr(e.operand, fn);
          // `*p` reads one element of the pointee type. `char`/`unsigned
          // char` pointers must load a byte, exactly like `p[i]`; otherwise
          // `*p == 'G'` compares the first eight input bytes as one word.
          this.emitElemLoad(0, 0, 0, dsz);
          return et;
        }
        if (e.op === '++' || e.op === '--') {
          return this.incdec({ kind: 'preinc', op: e.op, operand: e.operand }, fn);
        }
        const t = this.expr(e.operand, fn);
        if (e.op === '-') {
          if (t === 'string') throw new CompileError('unary - on a string', e);
          if (t === 'float') {
            a.emit(fmovFromGpr(0, 0));
            a.emit(fneg(0, 0));
            a.emit(fmovToGpr(0, 0));
            return 'float';
          }
          a.emit(neg(0, 0));
          return 'int';
        }
        if (e.op === '~') {
          if (t === 'string') throw new CompileError('unary ~ on a string', e);
          if (t === 'float') throw new CompileError('unary ~ on a floating point value', e);
          // ~x == -x - 1
          a.emit(neg(0, 0));
          a.emit(subImm(0, 0, 1));
          return 'int';
        }
        if (e.op === '+') return t;
        if (t === 'float') {
          // !x for floating point: compare against +0.0
          a.movImm(1, 0);
          a.emit(fmovFromGpr(1, 1));
          a.emit(fcmp(0, 1));
          const fyes = this.label('fnot');
          a.movImm(0, 1);
          a.bcond(COND.EQ, fyes);
          a.movImm(0, 0);
          a.label(fyes);
          return 'int';
        }
        // `!p` on a pointer/string tests for the null address, exactly like an
        // integer zero test: `string` values are word-sized addresses.
        a.emit(cmpImm(0, 0));
        const yes = this.label('not');
        a.movImm(0, 1);
        a.bcond(COND.EQ, yes);
        a.movImm(0, 0);
        a.label(yes);
        return 'int';
      }
      case 'preinc':
      case 'postinc':
        return this.incdec(e, fn);
      case 'cond': {
        const elseL = this.label('telse');
        const endL = this.label('tend');
        this.emitCondition(e.cond, fn);
        a.cbz(0, elseL);
        const t1 = this.expr(e.then, fn);
        a.b(endL);
        a.label(elseL);
        const t2 = this.expr(e.else, fn);
        a.label(endL);
        return t1 === t2 ? t1 : 'int';
      }
      case 'call': {
        const refInner = this.refReturnInner(e, fn);
        const t = this.call(e, fn);
        if (refInner) {
          // Class references are represented by the object address already,
          // which is exactly what x0 holds. Scalar references must be read
          // through the returned address for value use. An integer referent
          // (`Vec<int>`'s `T& operator[]`) reads its narrow C width — the
          // backing heap array is 4-byte — everything else is one word.
          if (this.valueClassName(refInner)) return 'int';
          const it = typeOfName(refInner);
          this.emitElemLoad(0, 0, 0, this.elemStorageWidth(refInner));
          return it;
        }
        return t;
      }
      case 'index': {
        // Class values with a user-defined `operator[]` use that instead of
        // pointer arithmetic.
        const sub = this.classSubscript(e, fn, false);
        if (sub !== null) return typeOfName(sub);
        // a[i] -> ldr [a + i*elementSize]
        const et = this.elementTypeOf(e.object, fn);
        const elemSize = this.elementSizeOf(e.object, fn);
        // A constant index into a frame-resident array is one direct load
        // from the frame pointer; the base-pointer slot need not be read.
        const direct = this.frameArrayElemDisp(e, fn, elemSize);
        if (direct !== null) {
          this.emitFrameElemLoad(0, direct, elemSize);
          return et;
        }
        this.emitIndexAddress(e, fn, elemSize);
        // One element at its C width; a word load would read past a 4-byte
        // element into its neighbour.
        this.emitElemLoad(0, 0, 0, elemSize);
        return et;
      }
      case 'member': {
        // `Class::staticMember` reads from global storage.
        const sm = this.qualifiedStaticMember(e, fn);
        if (sm) {
          const g = this.globals.get(sm.key);
          if (!g) throw new CompileError(`static member '${e.object.name}::${e.name}' has no storage`, e);
          this.loadGlobal(g);
          return g.type;
        }
        // obj.field: need the object's class to find the field offset.
        const cls = this.objectClass(e.object, fn);
        if (cls) {
          const off = this.classFieldOffset(cls, e.name);
          if (off >= 0) {
            return this.fieldReadVia(e.object, off, fn, this.classFieldType(cls, e.name));
          }
          // Static members may also be read through an instance.
          const sm = this.staticMemberFor(cls, e.name);
          if (sm) {
            const g = this.globals.get(sm.key);
            if (!g) throw new CompileError(`static member '${cls}::${e.name}' has no storage`, e);
            this.loadGlobal(g);
            return g.type;
          }
          // `smart_ptr->field` dereferences through operator-> and reads the
          // field from the pointee (`std::optional<T>`, `std::unique_ptr<T>`).
          const pointee = this.classArrowPointee(e.object, fn);
          if (pointee) {
            const poff = this.classFieldOffset(pointee, e.name);
            if (poff >= 0) {
              const slot = fn.alloc(`__arrow${this.labelSeq++}`, 'ptr');
              this.sturLocal(0, slot);
              this.ldLocal(0, slot);
              if (poff > 0) a.emit(addImm(0, 0, poff));
              a.emit(ldr(0, 0, 0));
              return this.classFieldType(pointee, e.name);
            }
          }
        }
        // Namespace-qualified constant (`v8::internal::kApiSystemPointerSize`,
        // `std::nullopt`). Namespace bodies are flattened at parse time, so the
        // left side is not a real object.
        if (this.isNamespaceQualifier(e.object, fn)) {
          const g = this.globals.get(e.name);
          if (g) { this.loadGlobal(g); return g.type; }
          if (this.enumValues.has(e.name)) {
            a.movImm(0, this.enumValues.get(e.name));
            return 'int';
          }
        }
        // Scoped enum constant (`Color::RED`).
        if (e.object && e.object.kind === 'var' && this.enumDecls &&
            this.enumDecls.has(e.object.name) && this.enumValues.has(e.name)) {
          a.movImm(0, this.enumValues.get(e.name));
          return 'int';
        }
        // Constant from an anonymous enum nested in a class:
        // `BaseObject::kSlot` (the qualifier is a class, not an enum).
        if (e.object && e.object.kind === 'var' && this.classMap &&
            this.classMap.has(e.object.name)) {
          const q = `${e.object.name}::${e.name}`;
          if (this.enumValues.has(q)) {
            a.movImm(0, this.enumValues.get(q));
            return 'int';
          }
        }
        // An unscoped enum constant inherited from a base class
        // (`HandleWrap::kInternalFieldCount` declared by `AsyncWrap`).
        if (e.object && e.object.kind === 'var' && this.classMap) {
          const inherited = this.inheritedEnumConstant(e.object.name, e.name);
          if (inherited !== undefined) {
            a.movImm(0, inherited);
            return 'int';
          }
        }
        // Unknown member: yielding 0 would silently read the wrong location.
        if (this.isCpp() && !this.strict) { a.movImm(0, 0); return 'int'; }
        throw new CompileError(`unknown member '${e.name}'`, e);
      }
      case 'delete': {
        // Evaluate the pointer for side effects, then release. The runtime's
        // allocator has no free list yet, so __free is a no-op.
        if (e.operand) this.expr(e.operand, fn);
        a.bl('__free');
        a.movImm(0, 0);
        return 'int';
      }
      case 'arrayinit':
        return this.emitArrayInit(e, fn);
      case 'newarray': {
        // new T[n] / new T[]{...}
        if (e.init && (e.init.kind === 'arrayinit')) return this.emitArrayInit(e.init, fn, e.type);
        if (e.size) {
          const elemClass = this.classOfType(e.type);
          const elemSize = elemClass ? this.instanceSize(elemClass)
            : this.elemStorageWidth(e.type);
          const fields = elemClass ? (this.classFields.get(elemClass) || []) : [];
          const needsInit = !!elemClass && (
            this.classHasUserCtor(elemClass) ||
            this.classValueFields(elemClass).length > 0 ||
            fields.some((f) => f.isArray) ||
            this.classHasVtable(elemClass));
          this.expr(e.size, fn);
          const countSlot = fn.alloc(`__nac${this.labelSeq++}`, 'int');
          this.sturLocal(0, countSlot);
          a.movImm(1, elemSize);
          a.emit(mul(0, 0, 1));
          a.movImm(1, elemSize);
          a.emit(addReg(0, 0, 1));          // keep one element even for n == 0
          a.bl('__malloc');
          const baseSlot = fn.alloc(`__nab${this.labelSeq++}`, 'ptr');
          this.sturLocal(0, baseSlot);
          if (needsInit) {
            const indexSlot = fn.alloc(`__nai${this.labelSeq++}`, 'int');
            const top = this.label('newarr');
            const end = this.label('newarr');
            a.movImm(0, 0);
            this.sturLocal(0, indexSlot);
            a.label(top);
            this.ldLocal(0, indexSlot);
            this.ldLocal(1, countSlot);
            a.emit(cmpReg(0, 1));
            a.bcond(COND.GE, end);
            // x0 = base + index * elementSize
            this.ldLocal(0, baseSlot);
            a.emit(strPre(0, 31, -16));
            this.ldLocal(0, indexSlot);
            a.movImm(1, elemSize);
            a.emit(mul(0, 0, 1));
            a.emit(ldrPost(1, 31, 16));
            a.emit(addReg(0, 0, 1));
            if (this.classHasVtable(elemClass)) this.emitVtableInit(elemClass);
            this.emitInitClassFields(elemClass, fn);
            this.emitInitMemberArrays(elemClass, fn);
            if (this.classHasUserCtor(elemClass)) {
              this.emitCallCtor(elemClass, [], fn);
            }
            this.ldLocal(0, indexSlot);
            a.emit(addImm(0, 0, 1));
            this.sturLocal(0, indexSlot);
            a.b(top);
            a.label(end);
          }
          this.ldLocal(0, baseSlot);
          return 'ptr';
        }
        throw new CompileError('array allocation needs a size or initializer', e);
      }
      case 'new': {
        // Allocate an instance, install the vtable and run the constructor.
        if (e.type && this.classFields.has(e.type)) {
          if (e.brace) return this.emitAggregateInit(e, fn);
          this.emitAllocAndCtor(e.type, e.args || [], fn);
          return 'ptr';
        }
        // Scalar value construction (`uint64_t{1}`) yields the value itself,
        // not a heap allocation.
        if (e.type && e.brace && !e.isNew) {
          if (e.args && e.args.length) return this.expr(e.args[0], fn);
          a.movImm(0, 0);
          return 'int';
        }
        // Scalar allocation (`new uint64_t`, `new int`, `new char`, including
        // brace forms like `new uint64_t{1}`): the subset has no typedef
        // table, so any non-class type is a word (or a byte for char). A
        // one-argument form stores that value.
        if (e.type) {
          const base = String(e.type)
            .replace(/\b(?:const|volatile)\b/g, '')
            .replace(/[*&\s]+$/, '').trim();
          const size = this.isCharElemDecl(base) ? 1 : 8;
          a.movImm(0, size);
          a.bl('__malloc');
          if (e.args && e.args.length) {
            const slot = fn.alloc(`__newscalar${this.labelSeq++}`, 'ptr');
            this.sturLocal(0, slot);
            this.expr(e.args[0], fn);
            this.ldLocal(1, slot);
            if (size === 1) a.emit(strb(0, 1, 0));
            else a.emit(str(0, 1, 0));
            this.ldLocal(0, slot);
          }
          return 'ptr';
        }
        throw new CompileError(`cannot allocate unknown type '${e.type || '?'}'`, e);
      }
      case 'methodref':
        throw new CompileError('method references are not supported', e);
      case 'lambda': {
        if (!e.lambdaName) {
          throw new CompileError('lambda was not registered as a function', e);
        }
        if (e.captures && e.captures.length) return this.emitClosure(e, fn);
        a.addr(0, e.lambdaName);
        return 'ptr';
      }
      case 'spread':
        return this.expr(e.operand, fn);
      case 'assign': {
        const t = this.exprType(e.value, fn);
        this.assign(e, fn);
        return t;
      }
      case 'cast': {
        const t = this.expr(e.operand, fn);
        const ct = normalizeCastType(e.type);
        if (ct === 'float') return this.coerce(t, 'float');
        if (ct === 'ptr') { this.coerce(t, 'int'); return 'ptr'; }
        if (ct === 'int') {
          this.coerce(t, 'int');
          return 'int';
        }
        return t;
      }
      case 'instanceof':
        throw new CompileError('instanceof requires runtime type information, which is not implemented', e);
      case 'notnull':
        return this.expr(e.operand, fn);
      case 'offsetof': {
        const v = this.offsetofValue(e.typeText, e.member);
        if (v === null) {
          throw new CompileError(
            `offsetof(${e.typeText}, ${e.member}) could not be resolved`, e);
        }
        this.a.movImm(0, v);
        return 'int';
      }
      case 'sequence': {
        // Comma operator: evaluate left to right, yield the final value.
        let t = 'int';
        for (const part of e.items || []) t = this.expr(part, fn);
        return t;
      }
      default:
        throw new CompileError(`unsupported expression '${e.kind}'`, e);
    }
  }

  /**
   * @param {any} e @param {Fn} fn
   * @returns {'int'|'string'}
   */
  binary(e, fn) {
    const handled = this.binaryPrelude(e, fn);
    if (handled) return handled.type;
    const a = this.a;
    const op = e.op;

    // `(v >> a) | (v << (bits - a))` is a rotate. Lowering it to one `ror`
    // instead of two shifts and an OR is the single biggest win in the SHA-2
    // round loop.
    const rot = this.matchRotate(e, fn);
    if (rot) {
      this.expr(rot.value, fn);
      a.emit(rorImm(0, 0, rot.amount, rot.bits));
      // The 32-bit EXTR form writes w0, zero-extending the canonical result; a
      // 64-bit rotate needs no narrowing either, so the trunc is only for an
      // intermediate width (which matchRotate never produces).
      if (rot.bits !== 32 && rot.bits !== 64) this.truncIntResult(e, fn);
      return 'int';
    }

    // Constant shift count: one `lsl`/`lsr`/`asr` with an immediate instead of
    // materialising the count in x1 and shifting by register.
    const sh = this.matchShiftImm(e, fn);
    if (sh) {
      const logical = this.isUnsignedExpr(e.left, fn) ||
        this.isUnsignedExpr(e.right, fn);
      this.expr(e.left, fn);
      if (op === '<<') a.emit(lslImm(0, 0, sh.amount, sh.bits));
      else if (logical) a.emit(lsrImm(0, 0, sh.amount, sh.bits));
      else a.emit(asrImm(0, 0, sh.amount, sh.bits));
      // The W forms zero-extend their destination, so an unsigned 32-bit
      // result is already canonical; signed results need sign extension.
      if (!(sh.bits === 32 && logical)) this.truncIntResult(e, fn);
      return 'int';
    }

    this.expr(e.left, fn);
    // A literal, string address or scalar variable can be materialised
    // straight into x1, so the left operand never leaves x0. This removes the
    // push/pop pair that otherwise dominates arithmetic-heavy code.
    if (!this.emitSimpleInto(1, e.right, fn)) {
      a.emit(strPre(0, 31, -16));
      this.expr(e.right, fn);
      a.emit(movReg(1, 0));
      a.emit(ldrPost(0, 31, 16));
    }
    // A 32-bit result lowers to a 32-bit (w32) register form, which zeroes the
    // upper half of the destination register by itself; an unsigned result is
    // then canonical immediately.
    const unsigned = this.isUnsignedExpr(e.left, fn) ||
      this.isUnsignedExpr(e.right, fn);
    const desc = this.cIntResultType(e, fn);
    const w32 = !!desc && desc.bits === 32 &&
      (op === '+' || op === '-' || op === '*' || op === '&' ||
        op === '|' || op === '^' || op === '<<' || op === '>>');
    this.arith(op, e, unsigned, w32);
    // C integer arithmetic wraps at the width of the result type. The backing
    // word is 64-bit, so narrow explicitly, exactly as the x86 backend does,
    // unless the 32-bit register form (or a provably redundant bitwise trunc)
    // already produced the canonical value. Without that a 32-bit shift/OR
    // leaves stale bits above bit 31.
    if (!(w32 && desc.unsigned) && !this.bitwiseTruncRedundant(e, fn)) {
      this.truncIntResult(e, fn);
    }
    return 'int';
  }

  incdec(e, fn) {
    const a = this.a;
    if (e.operand.kind !== 'var') {
      const t = this.exprType(e.operand, fn);
      // Array element / pointer deref: use the generic address path.
      this.assignThroughAddress(
        { op: e.op === '--' ? '--' : '++', target: e.operand, line: e.line },
        fn,
      );
      return t;
    }
    const v = fn.lookup(e.operand.name);
    if (!v) {
      const g = this.globals.get(e.operand.name);
      if (g) {
        if (g.type === 'float') {
          this.loadGlobal(g);
          a.emit(fmovFromGpr(0, 0));
          a.movImm(1, f64bits(1));
          a.emit(fmovFromGpr(1, 1));
          if (e.kind === 'postinc') a.emit(fmovToGpr(9, 0));
          if (e.op === '--') a.emit(fsub(0, 0, 1));
          else a.emit(fadd(0, 0, 1));
          a.emit(fmovToGpr(0, 0));
          this.storeGlobal(g);
          if (e.kind === 'postinc') a.emit(movReg(0, 9));
          return 'float';
        }
        this.loadGlobal(g);
        if (e.kind === 'postinc') a.emit(movReg(9, 0));
        const step = this.incrementStep(g);
        if (e.op === '--') a.emit(subImm(0, 0, step));
        else a.emit(addImm(0, 0, step));
        this.storeGlobal(g);
        if (e.kind === 'postinc') a.emit(movReg(0, 9));
        return g.type;
      }
      if (this.isCpp() && !this.strict) { a.movImm(0, 0); return 'int'; }
      throw new CompileError(`unknown variable '${e.operand.name}'`, e);
    }
    const base = -8 * (v.slot + 1);
    if (v.isRef) {
      const isFloat = v.refValueType === 'float';
      const rw = isFloat ? 8 : this.elemStorageWidth(v.refValueType || v.type);
      this.ldLocal(1, v.slot);             // x1 = referent address
      a.emit(strPre(1, 31, -16));
      this.emitElemLoad(0, 1, 0, rw);      // old value
      if (isFloat) {
        a.emit(fmovFromGpr(0, 0));
        a.movImm(1, f64bits(1));
        a.emit(fmovFromGpr(1, 1));
        if (e.kind === 'postinc') a.emit(fmovToGpr(9, 0));
        if (e.op === '--') a.emit(fsub(0, 0, 1));
        else a.emit(fadd(0, 0, 1));
        a.emit(fmovToGpr(0, 0));
      } else {
        if (e.kind === 'postinc') a.emit(movReg(9, 0));
        const step = this.incrementStep(v);
        if (e.op === '--') a.emit(subImm(0, 0, step));
        else a.emit(addImm(0, 0, step));
      }
      a.emit(ldrPost(1, 31, 16));
      this.emitElemStore(0, 1, 0, rw);
      if (e.kind === 'postinc') a.emit(movReg(0, 9));
      return isFloat ? 'float' : (v.refValueType || 'int');
    }
    if (v.type === 'float') {
      this.ldLocal(0, v.slot);
      a.emit(fmovFromGpr(0, 0));
      a.movImm(1, f64bits(1));
      a.emit(fmovFromGpr(1, 1));
      if (e.kind === 'postinc') {
        a.emit(fmovToGpr(9, 0));
        if (e.op === '--') a.emit(fsub(0, 0, 1));
        else a.emit(fadd(0, 0, 1));
        a.emit(fmovToGpr(0, 0));
        this.sturLocal(0, v.slot);
        a.emit(movReg(0, 9));
      } else {
        if (e.op === '--') a.emit(fsub(0, 0, 1));
        else a.emit(fadd(0, 0, 1));
        a.emit(fmovToGpr(0, 0));
        this.sturLocal(0, v.slot);
      }
      return 'float';
    }
    this.ldLocal(0, v.slot);
    const step = this.incrementStep(v);
    if (e.kind === 'postinc') {
      a.emit(movReg(9, 0));
      if (e.op === '--') a.emit(subImm(0, 0, step));
      else a.emit(addImm(0, 0, step));
      this.sturLocal(0, v.slot);
      a.emit(movReg(0, 9));
    } else {
      if (e.op === '--') a.emit(subImm(0, 0, step));
      else a.emit(addImm(0, 0, step));
      this.sturLocal(0, v.slot);
    }
    return v.type;
  }

  /**
   * @param {any} e @param {Fn} fn
   * @returns {'int'|'string'}
   */
  call(e, fn) {
    const a = this.a;
    const callee = e.callee;

    // `std::move` / `std::forward` are identity operations here: class values
    // are represented by pointers, so there is nothing to move.
    if (this.isMoveForwardCall(e)) {
      return this.expr(e.args[0], fn);
    }

    // Immediately-invoked lambda and other non-symbol callees: evaluate the
    // callee (a lambda yields its function address) into a local slot, then
    // call through it. Capturing lambdas first build a closure object.
    if (callee.kind === 'lambda') {
      if (callee.captures && callee.captures.length) {
        return this.emitClosureCall(e, fn, callee,
          callee.params || [], callee.retType || null);
      }
      const slot = fn.alloc(`__fnptr${this.labelSeq++}`, 'ptr');
      this.expr(callee, fn);
      this.sturLocal(0, slot);
      this.emitArgs(e.args || [], [], fn);
      this.ldLocal(9, slot);
      a.emit(0xd63f0120);                 // blr x9
      this.emitStackCleanup();
      return 'int';
    }

    // A local variable holding a function address: `int (*f)(int) = add`.
    // Evaluate the slot, marshal the arguments, then call through x9.
    if (callee.kind === 'var') {
      const fv = fn.lookup(callee.name);
      if (fv && fv.isClosure) {
        return this.emitClosureCall(e, fn, callee,
          fv.closureParams || [], fv.closureRet || null);
      }
      if (fv && fv.isFnPtr) {
        const slot = fn.alloc(`__fnptr${this.labelSeq++}`, 'ptr');
        this.ldLocal(0, fv.slot);
        this.sturLocal(0, slot);
        this.emitArgs(e.args || [], [], fn);
        this.ldLocal(9, slot);
        a.emit(0xd63f0120);                 // blr x9
        this.emitStackCleanup();
        return 'int';
      }
    }

    // Indirect call through a function-pointer expression: `(*fp)(args)` or
    // `make_hash()(value)`. Evaluate the callee into a local slot (argument
    // marshalling may clobber x9), then `blr`.
    if (callee.kind !== 'var' && callee.kind !== 'member') {
      if (callee.kind === 'num') {
        throw new CompileError('call through a non-callable literal', e);
      }
      const slotName = `__fnptr${this.labelSeq++}`;
      const slot = fn.alloc(slotName, 'int');
      this.expr(callee, fn);
      this.sturLocal(0, slot);
      this.emitArgs(e.args || [], [], fn);
      this.ldLocal(9, slot);
      a.emit(0xd63f0120);                 // call x9
      this.emitStackCleanup();
      return 'int';
    }

    if (callee.kind === 'member') {
      const chain = memberChain(callee);
      const last = chain[chain.length - 1];
      if ((last === 'println' || last === 'print') && chain.length >= 2) {
        return this.print(e, fn, last === 'println');
      }
      // Infix call: `a until b` -> callee {object:a, name:'until'}, args:[b]
      if (e.infix && last) {
        const name = last;
        const target = this.selectOverload(
          this.candidatesFor(null, name), [callee.object, ...(e.args || [])], fn,
          `function '${name}'`);
        // Emit LHS (object) then RHS args
        this.expr(callee.object, fn);
        a.emit(strPre(0, 31, -16));
        for (const arg of e.args) {
          this.expr(arg, fn);
          a.emit(strPre(0, 31, -16));
        }
        // Load args in order (LHS at 0, args at 1..)
        for (let i = (e.args.length + 1) - 1; i >= 0; i--) a.emit(ldrPost(i, 31, 16));
        if (target) a.bl(target.symbol || symbolName(target.owner, target.name));
        else if (!this.strict) a.bl('__dummy');
        else throw new CompileError(`unknown infix function '${name}'`, e);
        return target ? (this.retOf(target) === 'string' ? 'string' : 'int') : 'int';
      }
      // Method call on an object (`m.sq(x)`). Our flattened class methods are
      // registered by bare name, so resolve the last chain element. The implicit
      // `this` pointer is passed as the first argument to match the synthesized
      // parameter in emitFunction (only for instance methods).
      const objectClass = this.objectClass(callee.object, fn);
      // Calls through a function-pointer field (`settings->on_url(at, len)`)
      // resolve to a function-pointer typedef alias or an inline `int (*)(...)`
      // spelling. Marshal the arguments normally and call the stored address
      // through x9.
      if (objectClass && !this.findMethodCandidates(objectClass, last).length) {
        const fp = this.fnPtrFieldType(objectClass, last);
        if (fp) {
          const off = this.classFieldOffset(objectClass, last);
          if (off < 0) {
            throw new CompileError(
              `function-pointer field '${last}' has no layout in '${objectClass}'`, e);
          }
          const slot = fn.alloc(`__fncall${this.labelSeq++}`, 'ptr');
          this.expr(callee.object, fn);   // x0 = receiver (object address)
          if (off > 0) a.emit(addImm(0, 0, off));
          a.emit(ldr(0, 0, 0));           // x0 = stored function address
          this.sturLocal(0, slot);
          this.emitArgs(e.args || [], [], fn);
          this.ldLocal(9, slot);
          a.emit(0xd63f0120);             // blr x9
          this.emitStackCleanup();
          return 'int';
        }
      }
      let method = null;
      if (objectClass) {
        const methods = this.findMethodCandidates(objectClass, last);
        if (methods.length) {
          method = this.selectOverload(methods, e.args || [], fn, `method '${last}'`);
        }
      }
      // Qualified static call: `ClassName::method(args)`.
      if (!method && callee.object && callee.object.kind === 'var' &&
          this.classMap && this.classMap.has(callee.object.name)) {
        const methods = this.findMethodCandidates(callee.object.name, last);
        if (methods.length) {
          method = this.selectOverload(methods, e.args || [], fn, `method '${last}'`);
        }
      }
      if (!method) {
        const free = this.candidatesFor(null, last);
        if (free.length) {
          method = this.selectOverload(free, e.args || [], fn, `function '${last}'`);
        }
      }
      // Legacy bare-name fallback for methods declared only in another class
      // (header declaration resolved elsewhere) or for statics called without
      // their class. Prefer the receiver's class candidates above.
      if (!method) {
        const methods = this.lookupMethodCandidates(last);
        if (methods.length) {
          method = this.selectOverload(methods, e.args || [], fn, `method '${last}'`);
        }
      }
      const isStatic0 = !!(method && method.mods && method.mods.includes('static'));
      // A free function/template with no owning class is not an instance method
      // even when it was found through the bare-name fallback and the receiver
      // has a class (`this->map(...)` where `SkM44::map` is only declared).
      // Fall through to declared-member stubbing / namespaced free calls.
      const freeTemplate = !!method && !method.owner && !isStatic0;
      if (method && !freeTemplate) {
        const isStatic = method.mods && method.mods.includes('static');

        // A method is polymorphic when declared virtual or when it overrides.
        // Instantiated templates are called directly (their label is unique).
        const isVirtual = (method.isVirtual || method.isOverride) && !isStatic && !method.isInstantiation;
        // Methods inherited from a secondary base need `this` moved to that
        // base subobject. Their slots are not in the primary vtable, so they
        // are called directly rather than through vtable dispatch.
        const thisAdjust = objectClass
          ? this.baseSubobjectOffset(objectClass, method.owner || objectClass) : 0;
        const needsVtableDispatch = isVirtual && objectClass &&
          this.classHasVtable(objectClass) && thisAdjust === 0;

        if (isStatic) {
          // Static call: `ClassName.method(args)` — no implicit this. A static
          // function template is instantiated from the call-site argument types.
          if (method.templateParams && method.templateParams.length) {
            method = this.specializeFunction(method, this.inferTemplateArgs(method, e.args, fn));
          }
          const nreg = this.emitArgs(e.args, method.params, fn);
          const methodName = method.symbol || symbolName(method.owner, method.name);
          a.bl(methodName);
          this.emitStackCleanup();
        } else if (needsVtableDispatch) {
          // Virtual method call through vtable
          const totalArgs = this.emitArgs(e.args, method.params, fn, callee.object, thisAdjust);

          // Now x0 has the object pointer
          // Load vtable pointer from [x0 + 0]
          a.emit(ldr(9, 0, 0));  // x9 = vtable pointer

          // Get vtable slot index
          const slotIdx = this.vtableSlotIndex(objectClass, method.name, method);
          if (slotIdx >= 0) {
            // Load method pointer from vtable[slot]
            a.emit(ldr(10, 9, slotIdx * 8));  // x10 = method pointer
            // Indirect call through x10
            a.emit(0xd63f0140);  // call x10
          } else {
            // Missing vtable entry: fall back to a direct call so a base
            // method that was not marked `virtual` in the parsed source still
            // links (permissive C++ mode). Use the defining owner's symbol.
            const fallbackOwner = method.owner || objectClass;
            const label = method.symbol || symbolName(fallbackOwner, method.name);
            if (this.fns.has(label)) a.bl(label);
            else if (!this.strict) a.bl(this.makeStub(method, method.name));
            else throw new CompileError(`no vtable entry for '${method.name}'`, e);
          }
          this.emitStackCleanup();
        } else {
          // Regular instance method call (non-virtual or no vtable)
          const totalArgs = this.emitArgs(e.args, method.params, fn, callee.object, thisAdjust);
          const methodName = method.symbol || symbolName(method.owner, method.name);
          a.bl(methodName);
          this.emitStackCleanup();
        }
        return this.retOf(method);
      }
      // Declared but not defined in this translation unit (a header-only
      // declaration whose body lives in a .cpp). Without a linker this cannot
      // be resolved, so strict mode reports it instead of linking a stub.
      const declared = objectClass ? this.findDeclaredMethod(objectClass, last) : null;
      if (declared) {
        // An inherited method declared without a body may be implemented in a
        // base translation unit that this permissive build cannot link. Emit a
        // declared stub for it instead of rejecting the call; a method declared
        // on the receiver itself still fails loudly in strict mode.
        const inherited = declared.owner && objectClass && declared.owner !== objectClass;
        if (this.strict && !inherited) {
          throw new CompileError(`call to undefined method '${last}' (declared but no body)`, e);
        }
        const stubName = this.makeStub(declared, last, inherited);
        if (declared.mods && declared.mods.includes('static')) {
          const nreg = this.emitArgs(e.args, declared.params, fn);
        } else {
          const nreg = this.emitArgs(e.args, declared.params, fn, callee.object);
        }
        a.bl(stubName);
        this.emitStackCleanup();
        return normalizeRet(declared.retType) === 'void' ? 'int' : this.retOf(declared);
      }
      // Namespace-qualified free functions (`std::min`, `skia_private::...`)
      // and other unresolved member calls in C++: call the bare name if it is
      // defined, otherwise emit a stub so the translation unit links.
      if (this.program && this.program.lang === 'cpp') {
        // Namespace-qualified stdio (`std::printf`) resolves to the built-in.
        if ((last === 'printf' || last === 'puts' || last === 'putchar') &&
            !this.candidatesFor(null, last).length) {
          if (last === 'printf') return this.printf(e, fn);
          if (last === 'puts') return this.puts(e, fn);
          return this.putchar(e, fn);
        }
        // Preprocessor macros on a header are not functions. A call left over
        // after preprocessing is a bug, not a no-op with value zero.
        if (this.macros.has(last)) {
          if (this.strict) throw new CompileError(`call to macro '${last}' was not expanded`, e);
          const nreg = this.emitArgs(e.args, [], fn);
          this.emitStackCleanup();
          a.movImm(0, 0);
          return 'int';
        }
        let target = this.selectOverload(
          this.candidatesFor(null, last), e.args || [], fn, `function '${last}'`);
        if (target) {
          const nreg = this.emitArgs(e.args, target.params, fn);
          a.bl(target.symbol || symbolName(target.owner, target.name));
          this.emitStackCleanup();
          return this.retOf(target);
        }
        // `std::min`/`std::max` are templates from <algorithm>; lower them
        // directly instead of requiring the header's definition.
        if ((last === 'min' || last === 'max') && chain.includes('std') &&
            e.args && e.args.length === 2) {
          const s0 = fn.alloc(`__mm${this.labelSeq++}`, 'int');
          const s1 = fn.alloc(`__mm${this.labelSeq++}`, 'int');
          this.expr(e.args[0], fn);
          this.sturLocal(0, s0);
          this.expr(e.args[1], fn);
          this.sturLocal(0, s1);
          this.ldLocal(0, s0);
          this.ldLocal(1, s1);
          a.emit(cmpReg(0, 1));
          const keep = this.label('mm');
          a.bcond(last === 'min' ? COND.LT : COND.GT, keep);
          a.emit(movReg(0, 1));
          a.label(keep);
          this.emitStackCleanup();
          return 'int';
        }
        // `std::sort(first, last, cmp?)` from <algorithm>. Class elements
        // compare through their `operator<`; scalars compare with the built-in
        // `<` on the element's C width (not the runtime's 8-byte word sort,
        // which would corrupt 4/2/1-byte element arrays).
        // `std::stable_sort` shares the insertion-sort lowering: insertion
        // sort is stable, so the two names produce identical behaviour.
        if ((last === 'sort' || last === 'stable_sort') &&
            chain.includes('std') && e.args &&
            (e.args.length === 2 || e.args.length === 3)) {
          return this.emitSortWithComparator(e, fn);
        }
        if (this.strict) {
          throw new CompileError(`call to undefined function '${chain.join('.')}'`, e);
        }
        const stubName = this.makeStub({ retType: 'int', line: e.line }, last);
        const nreg = this.emitArgs(e.args, [], fn);
        a.bl(stubName);
        this.emitStackCleanup();
        return 'int';
      }
      throw new CompileError(`unsupported method call '${chain.join('.')}'`, e);
    }
    if (callee.kind !== 'var') throw new CompileError(`unsupported call target '${callee.kind}'`, e);

    const name = callee.name;
    if (name === 'println' || name === 'print') return this.print(e, fn, name === 'println');
    // C stdio subset. A user-defined function of the same name wins.
    if ((name === 'printf' || name === 'puts' || name === 'putchar') &&
        !this.candidatesFor(null, name).length &&
        !(fn.owner && this.candidatesFor(fn.owner, name).length)) {
      if (name === 'printf') return this.printf(e, fn);
      if (name === 'puts') return this.puts(e, fn);
      return this.putchar(e, fn);
    }

    // Freestanding libc surface: the runtime owns malloc/mem*/str*/abort as
    // word routines; a user-defined definition of the same name wins.
    if (this.isCpp() && !this.candidatesFor(null, name).length &&
        !(fn.owner && this.candidatesFor(fn.owner, name).length)) {
      const libc = LIBC_CALLS.get(name);
      if (libc) {
        this.emitArgs(e.args || [], (e.args || []).map(() => ({ type: 'ptr' })), fn);
        a.bl(libc.label);
        this.emitStackCleanup();
        return libc.ret;
      }
      // `fprintf(stderr|stdout|stdin, fmt, ...)`: the FILE first argument is
      // dropped (fd 2/1 shapes share one inline printf lowering). Deviation
      // from C: stderr output goes to fd 1 in this first slice.
      if ((name === 'fprintf' || name === 'printf_s') && (e.args || []).length >= 2 &&
          e.args[0].kind === 'var' &&
          ['stderr', 'stdout', 'stdin'].includes(e.args[0].name) &&
          !this.fn.lookup(e.args[0].name) && !this.globals.get(e.args[0].name)) {
        const fmt = e.args[1];
        if (fmt.kind !== 'str') {
          throw new CompileError('fprintf requires a string literal format', e);
        }
        return this.printf({ ...e, args: e.args.slice(1) }, fn);
      }
    }

    // Functional cast: `int(x)`, `uint32_t(x)`, `ULL(x)`, and enum-type
    // conversions (`chars_format(1 << 5)`). The parser represents these as
    // calls, so lower them as casts instead of unknown functions. A
    // user-defined function with the same name wins (Kotlin allows `fun double`).
    if (this.isCastCall(name) &&
        !this.candidatesFor(null, name).length &&
        !(fn.owner && this.candidatesFor(fn.owner, name).length)) {
      if ((e.args || []).length !== 1) {
        throw new CompileError(`type '${name}' used with ${(e.args || []).length} arguments`, e);
      }
      const t = this.expr(e.args[0], fn);
      const ct = typeOfName(name);
      if (ct === 'float') return this.coerce(t, 'float');
      if (ct === 'int') { this.coerce(t, 'int'); return 'int'; }
      return t;
    }

    // Bare instance-method call inside a class method, e.g. `area()` inside
    // `Rect::scaled`. C++ member lookup finds the method in the class or its
    // bases; virtual calls must dispatch through the object's vtable.
    if (fn.owner && this.classMap) {
      const candidates = this.findMethodCandidates(fn.owner, name);
      const method = candidates.length
        ? this.selectOverload(candidates, e.args || [], fn, `method '${name}'`)
        : null;
      if (method) {
        const isStatic = method.mods && method.mods.includes('static');
        const thisVar = fn.lookup('this');
        if (isStatic) {
          const total = this.emitArgs(e.args, method.params, fn);
          a.bl(method.symbol || symbolName(method.owner || fn.owner, method.name));
          this.emitStackCleanup();
          return this.retOf(method);
        }
        // Out-of-class definitions lose their `static` modifier, so a method
        // without an implicit `this` in scope is called as a plain function.
        if (thisVar) {
          const ownerClass = method.owner || fn.owner;
          const thisAdjust = this.baseSubobjectOffset(fn.owner, ownerClass);
          const total = this.emitArgs(e.args, method.params, fn,
            { kind: 'var', name: 'this' }, thisAdjust);
          const isVirtual = (method.isVirtual || method.isOverride) && !method.isInstantiation &&
            this.classHasVtable(ownerClass) && thisAdjust === 0;
          const slot = isVirtual ? this.vtableSlotIndex(ownerClass, name, method) : -1;
          if (slot >= 0) {
            a.emit(ldr(9, 0, 0));               // x9 = vtable
            a.emit(ldr(10, 9, slot * 8));       // x10 = impl
            a.emit(0xd63f0140);                 // call x10
          } else {
            a.bl(method.symbol || symbolName(ownerClass, method.name));
          }
          this.emitStackCleanup();
          return this.retOf(method);
        }
      }
    }

    // Freestanding libc subset implemented by the runtime.
    if (this.program && this.program.lang === 'cpp') {
      const libc = Object.assign(Object.create(null), {
        strlen: { label: '__strlen', params: [{ type: 'char*' }], ret: 'int' },
        strcmp: { label: '__strcmp', params: [{ type: 'char*' }, { type: 'char*' }], ret: 'int' },
        strcpy: {
          label: '__strcpy', params: [{ type: 'char*' }, { type: 'char*' }], ret: 'ptr',
        },
        strncpy: {
          label: '__strncpy',
          params: [{ type: 'char*' }, { type: 'char*' }, { type: 'int' }],
          ret: 'ptr',
        },
        strcat: {
          label: '__strcat_c', params: [{ type: 'char*' }, { type: 'char*' }], ret: 'ptr',
        },
        strncat: {
          label: '__strncat',
          params: [{ type: 'char*' }, { type: 'char*' }, { type: 'int' }],
          ret: 'ptr',
        },
        strncmp: {
          label: '__strncmp',
          params: [{ type: 'char*' }, { type: 'char*' }, { type: 'int' }],
          ret: 'int',
        },
        strchr: { label: '__strchr', params: [{ type: 'char*' }, { type: 'int' }], ret: 'ptr' },
        strrchr: { label: '__strrchr', params: [{ type: 'char*' }, { type: 'int' }], ret: 'ptr' },
        strstr: { label: '__strstr', params: [{ type: 'char*' }, { type: 'char*' }], ret: 'ptr' },
        strdup: { label: '__strdup', params: [{ type: 'char*' }], ret: 'ptr' },
        memchr: {
          label: '__memchr',
          params: [{ type: 'char*' }, { type: 'int' }, { type: 'int' }],
          ret: 'ptr',
        },
        memcpy: {
          label: '__memcpy',
          params: [{ type: 'char*' }, { type: 'char*' }, { type: 'int' }],
          ret: 'ptr',
        },
        memmove: {
          label: '__memmove',
          params: [{ type: 'char*' }, { type: 'char*' }, { type: 'int' }],
          ret: 'ptr',
        },
        memset: {
          label: '__memset',
          params: [{ type: 'char*' }, { type: 'int' }, { type: 'int' }],
          ret: 'ptr',
        },
        memcmp: {
          label: '__memcmp',
          params: [{ type: 'char*' }, { type: 'char*' }, { type: 'int' }],
          ret: 'int',
        },
        malloc: { label: '__malloc', params: [{ type: 'int' }], ret: 'ptr' },
        calloc: {
          label: '__calloc', params: [{ type: 'int' }, { type: 'int' }], ret: 'ptr',
        },
        realloc: {
          label: '__realloc', params: [{ type: 'ptr' }, { type: 'int' }], ret: 'ptr',
        },
        free: { label: '__free', params: [{ type: 'ptr' }], ret: 'int' },
        atoi: { label: '__atoi', params: [{ type: 'char*' }], ret: 'int' },
        atol: { label: '__atol', params: [{ type: 'char*' }], ret: 'int' },
        strtol: {
          label: '__strtol',
          params: [{ type: 'char*' }, { type: 'ptr' }, { type: 'int' }],
          ret: 'int',
        },
        abs: { label: '__abs', params: [{ type: 'int' }], ret: 'int' },
        labs: { label: '__labs', params: [{ type: 'int' }], ret: 'int' },
        abort: { label: '__abort', params: [], ret: 'int' },
        exit: { label: '__exit', params: [{ type: 'int' }], ret: 'int' },
      })[name];
      if (libc && !this.candidatesFor(null, name).length &&
          !(fn.owner && this.candidatesFor(fn.owner, name).length)) {
        this.emitArgs(e.args, libc.params, fn);
        a.bl(libc.label);
        this.emitStackCleanup();
        return libc.ret;
      }
    }

    let target = this.selectOverload(
      this.candidatesFor(null, name), e.args || [], fn, `function '${name}'`);
    // If not found and we're inside a method, try looking for a method with the same name
    if (!target && fn.owner) {
      target = this.selectOverload(
        this.findMethodCandidates(fn.owner, name), e.args || [], fn, `method '${name}'`);
    }
    // Java/Kotlin statics are also callable by bare name from other classes.
    if (!target) {
      target = this.selectOverload(
        this.lookupMethodCandidates(name), e.args || [], fn, `method '${name}'`);
    }
    if (!target) {
      // Macros expand at preprocessing time; a call to one is a bug.
      if (this.isCpp() && this.macros.has(name)) {
        if (this.strict) throw new CompileError(`call to macro '${name}' was not expanded`, e);
        const nreg = this.emitArgs(e.args, [], fn);
        this.emitStackCleanup();
        a.movImm(0, 0);
        return 'int';
      }
      // A call to a function with no body cannot be compiled without a linker.
      if (this.program && this.program.lang === 'cpp' && !this.strict) {
        const stubName = this.makeStub({ retType: 'int', line: e.line }, name);
        const nreg = this.emitArgs(e.args, [], fn);
        a.bl(stubName);
        this.emitStackCleanup();
        return 'int';
      }
      throw new CompileError(`call to unknown function '${name}'`, e);
    }
    const nreg = this.emitArgs(e.args, target.params, fn);
    const targetName = target.symbol || symbolName(target.owner, target.name);
    a.bl(targetName);
    this.emitStackCleanup();
    return this.retOf(target);
  }

  slotOff(slot) {
    return -8 * (slot + 1);
  }

  /**
   * Store a word into a local slot. Slots live at `[x29, -8*(slot+1)]`, but
   * STUR encodes only a signed 9-bit byte offset (±255); deeper frames route
   * the offset through x9 scratch (`movImm x9, off; add x9, x29, x9; str`).
   * @param {number} rt @param {number} slot
   */
  sturLocal(rt, slot) {
    const off = this.slotOff(slot);
    if (off >= -256 && off <= 255) {
      this.a.emit(stur(rt, 29, off));
      return;
    }
    // x16 is IP0 (intra-procedure scratch): unlike x9 it is never live
    // across a codegen-emitted store/load sequence, so spilling the address
    // through it cannot clobber a pending value.
    this.frameScratchAddr(off);
    this.a.emit(str(rt, 16, 0));
  }

  /**
   * AArch64 ADD/SUB encode a 12-bit unsigned immediate, so a folded subscript
   * displacement beyond that falls back to the runtime multiply path.
   * @param {number} disp @returns {boolean}
   */
  dispFits(disp) {
    return disp >= -4095 && disp <= 4095;
  }

  /**
   * ADD with a shifted register scales an index by any power of two.
   * @param {number} elemSize @returns {boolean}
   */
  canScaledIndex(elemSize) {
    if (elemSize < 1) return false;
    for (let n = elemSize; n > 1; n >>= 1) if (n & 1) return false;
    return true;
  }

  /**
   * `rd = rn + rm * elemSize` via ADD Xd, Xn, Xm, LSL #log2(elemSize).
   * @param {number} rd @param {number} rn @param {number} rm
   * @param {number} elemSize @returns {boolean}
   */
  emitScaledIndexAddTo(rd, rn, rm, elemSize) {
    if (!this.canScaledIndex(elemSize)) return false;
    let shift = 0;
    for (let n = elemSize; n > 1; n >>= 1) shift++;
    this.a.emit(addRegShift(rd, rn, rm, shift));
    return true;
  }

  /**
   * x0 = base of the frame slot region — the bijective-state replacement for
   * `movImm(0, size); bl('__malloc')`, identical contract to the x86 backend.
   * @param {number} disp bytes from fp (x29) down to the region base
   */
  emitFrameArrayBase(disp) {
    const a = this.a;
    if (disp >= 0 && disp <= 4095) {
      a.emit(subImm(0, 29, disp)); // x0 = fp - disp
    } else {
      a.movImm(1, disp);           // ADD/SUB imm is 12 bits on AArch64
      a.emit(subReg(0, 29, 1));    // x0 = fp - disp
    }
  }

  /**
   * Zero `plan.bytes` behind the frame-array pointer currently in x0.
   * Inline STR (scaled, up to 32760 bytes) for small fills, tight 8-byte
   * stride loop beyond that; matches the zero-filled mmap contract.
   * @param {{words: number, bytes: number}} plan
   */
  emitZeroSlotRegion(plan) {
    const a = this.a;
    const words = plan.words;
    a.movImm(1, 0);                       // x1 = 0 (word-granular fill)
    if (plan.bytes <= 1024) {
      for (let i = 0; i < words; i++) a.emit(str(1, 0, i * 8));
    } else {
      a.movImm(2, words);                 // x2 = words outstanding
      const lz = `__zerofill${this.labelSeq++}`;
      a.label(lz);
      a.emit(str(1, 0, 0));               // [x0] = 0
      a.emit(addImm(0, 0, 8));            // x0 += 8 (consumes 8 bytes)
      a.emit(subImm(2, 2, 8));            // words -= 1
      a.cbnz(2, lz);
    }
  }

  /**
   * Compute `x16 = x29 + disp` for a displacement the load/store immediate
   * forms cannot encode. x16 is the intra-procedure scratch register, so it is
   * never live across the load/store that follows.
   * @param {number} disp
   */
  frameScratchAddr(disp) {
    const a = this.a;
    if (disp >= -4095 && disp <= 4095) {
      if (disp < 0) a.emit(subImm(16, 29, -disp));
      else if (disp > 0) a.emit(addImm(16, 29, disp));
      else a.emit(movReg(16, 29));
      return;
    }
    a.movImm(16, disp);
    a.emit(addReg(16, 29, 16));
  }

  /** Load an element of a frame-resident array via a direct x29-relative read. */
  emitFrameElemLoad(rt, disp, size) {
    if (disp >= -255) {
      this.emitElemLoad(rt, 29, disp, size);
      return;
    }
    this.frameScratchAddr(disp);
    this.emitElemLoad(rt, 16, 0, size);
  }

  /** Store an element of a frame-resident array via a direct x29-relative write. */
  emitFrameElemStore(rt, disp, size) {
    if (disp >= -255) {
      this.emitElemStore(rt, 29, disp, size);
      return;
    }
    this.frameScratchAddr(disp);
    this.emitElemStore(rt, 16, 0, size);
  }

  /**
   * Load a word from a local slot; the deep-operand twin of {@link sturLocal}.
   * @param {number} rt @param {number} slot
   */
  ldLocal(rt, slot) {
    const off = this.slotOff(slot);
    if (off >= -256 && off <= 255) {
      this.a.emit(ldur(rt, 29, off));
      return;
    }
    this.frameScratchAddr(off);
    this.a.emit(ldr(rt, 16, 0));
  }

  /**
   * Position of the frame-size instruction emitted by
   * {@link GenBase#emitFunction}, ready to be patched once the body has
   * allocated its locals.
   * @returns {number}
   */
  framePatchAt() {
    return this.a.words.length;
  }

  /**
   * Rewrite the prologue's placeholder frame adjustment now that the frame
   * size is known. ADD/SUB-immediate encodes only 12 bits, so a frame above
   * one page is established by a strip of 4-KB SUB instructions spliced into
   * the prologue; `insert` re-offsets labels and fixups so the pass-to-pass
   * word layout stays identical.
   * @param {number} at @param {number} frame
   */
  patchFrameSize(at, frame) {
    const chunks = Math.max(1, Math.ceil(frame / 4080));
    if (chunks > 1) this.a.insert(at + 1, chunks - 1);
    let left = frame;
    for (let i = 0; i < chunks; i++) {
      const take = Math.min(4080, left);
      this.a.words[at + i] = subImm(31, 31, take);
      left -= take;
    }
  }

  /**
   * Branch to the address held in `reg` (`blr`).
   * @param {number} reg
   */
  emitIndirectCall(reg) {
    this.a.emit(0xd63f0000 | ((reg & 31) << 5));
  }
}

export const generate = createGenerate(Gen);
