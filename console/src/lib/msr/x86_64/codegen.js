/**
 * Code generator: C/C++/Java/Kotlin subset AST -> x86-64 machine code + data.
 *
 * Values live in RAX. Binary operators use the stack for temporaries; locals
 * live below RBP in the frame established by the prologue. Shared frontend
 * semantics (types, overloads, templates, class layout) live in GenBase in
 * lib/lang/cppcodegen.js; this file owns instruction selection and the ABI.
 */

import {
  COND, Asm, addImm, addReg, andReg, asrv, callReg, cmpImm, cmpReg, eorReg, fadd, fcmp, fdiv,
  fmovFromGpr, fmovToGpr, fmul, fneg, fsub, fcvtzs, ldpPost, leaScaled, ldr, ldrb, ldrPost, ldur, lslv,
  lsrv, movReg, movz, mul, msub, neg, orrReg, ret, rorImm, sarImm, scvtf, sdiv, shlImm, shrImm, stpPre,
  str, strb, strPre, subImm,
  subReg, stur, udiv, ctz, clz, popcount, bswap64,
} from './encode.js';
import * as enc from './encode.js';
import { emitRuntime } from './runtime.js';
import { debug, env, flag, number } from '../debug.js';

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

/**
 * Freestanding libc subset implemented by the x86_64 runtime. Kept at module
 * scope so the type checker can answer `exprType()` for a runtime call
 * (`double x = trunc(v)` must see "float", not "int") without re-evaluating
 * the expression.
 */
const RUNTIME_LIBC = Object.assign(Object.create(null), {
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
        open: {
          label: '__open',
          params: [{ type: 'char*' }, { type: 'int' }, { type: 'int' }],
          ret: 'int',
        },
        read: {
          label: '__read',
          params: [{ type: 'int' }, { type: 'char*' }, { type: 'int' }],
          ret: 'int',
        },
        write: {
          label: '__write',
          params: [{ type: 'int' }, { type: 'char*' }, { type: 'int' }],
          ret: 'int',
        },
        close: { label: '__close', params: [{ type: 'int' }], ret: 'int' },
        lseek: {
          label: '__lseek',
          params: [{ type: 'int' }, { type: 'int' }, { type: 'int' }],
          ret: 'int',
        },
        mkdir: {
          label: '__mkdir',
          params: [{ type: 'char*' }, { type: 'int' }],
          ret: 'int',
        },
        unlink: { label: '__unlink', params: [{ type: 'char*' }], ret: 'int' },
        malloc: { label: '__malloc', params: [{ type: 'int' }], ret: 'ptr' },
        calloc: {
          label: '__calloc', params: [{ type: 'int' }, { type: 'int' }], ret: 'ptr',
        },
        realloc: {
          label: '__realloc', params: [{ type: 'ptr' }, { type: 'int' }], ret: 'ptr',
        },
        free: { label: '__free', params: [{ type: 'ptr' }], ret: 'int' },
        malloc_usable_size: {
          label: '__malloc_usable_size', params: [{ type: 'ptr' }], ret: 'int',
        },
        atoi: { label: '__atoi', params: [{ type: 'char*' }], ret: 'int' },
        atol: { label: '__atol', params: [{ type: 'char*' }], ret: 'int' },
        strtol: {
          label: '__strtol',
          params: [{ type: 'char*' }, { type: 'ptr' }, { type: 'int' }],
          ret: 'int',
        },
        abs: { label: '__abs', params: [{ type: 'int' }], ret: 'int' },
        labs: { label: '__labs', params: [{ type: 'int' }], ret: 'int' },
        // <math.h>: implemented by the x86_64 runtime's libm group (libm.js).
        // Doubles travel as raw IEEE-754 bits in the integer argument
        // registers, which is what every other runtime routine does too.
        fabs: { label: '__fabs', params: [{ type: 'double' }], ret: 'float' },
        fabsf: { label: '__fabs', params: [{ type: 'float' }], ret: 'float' },
        floor: { label: '__floor', params: [{ type: 'double' }], ret: 'float' },
        floorf: { label: '__floor', params: [{ type: 'float' }], ret: 'float' },
        ceil: { label: '__ceil', params: [{ type: 'double' }], ret: 'float' },
        ceilf: { label: '__ceil', params: [{ type: 'float' }], ret: 'float' },
        trunc: { label: '__trunc', params: [{ type: 'double' }], ret: 'float' },
        truncf: { label: '__trunc', params: [{ type: 'float' }], ret: 'float' },
        round: { label: '__round', params: [{ type: 'double' }], ret: 'float' },
        roundf: { label: '__round', params: [{ type: 'float' }], ret: 'float' },
        rint: { label: '__rint', params: [{ type: 'double' }], ret: 'float' },
        nearbyint: { label: '__nearbyint', params: [{ type: 'double' }], ret: 'float' },
        lrint: { label: '__lrint', params: [{ type: 'double' }], ret: 'int' },
        llrint: { label: '__llrint', params: [{ type: 'double' }], ret: 'int' },
        lround: { label: '__lround', params: [{ type: 'double' }], ret: 'int' },
        llround: { label: '__llround', params: [{ type: 'double' }], ret: 'int' },
        sqrt: { label: '__sqrt', params: [{ type: 'double' }], ret: 'float' },
        sqrtf: { label: '__sqrt', params: [{ type: 'float' }], ret: 'float' },
        frexp: { label: '__frexp', params: [{ type: 'double' }, { type: 'int*' }], ret: 'float' },
        ldexp: { label: '__ldexp', params: [{ type: 'double' }, { type: 'int' }], ret: 'float' },
        scalbn: { label: '__scalbn', params: [{ type: 'double' }, { type: 'int' }], ret: 'float' },
        scalbln: { label: '__scalbln', params: [{ type: 'double' }, { type: 'int' }], ret: 'float' },
        fmod: { label: '__fmod', params: [{ type: 'double' }, { type: 'double' }], ret: 'float' },
        fmodf: { label: '__fmod', params: [{ type: 'float' }, { type: 'float' }], ret: 'float' },
        remainder: { label: '__remainder', params: [{ type: 'double' }, { type: 'double' }], ret: 'float' },
        exp: { label: '__exp', params: [{ type: 'double' }], ret: 'float' },
        expf: { label: '__exp', params: [{ type: 'float' }], ret: 'float' },
        exp2: { label: '__exp2', params: [{ type: 'double' }], ret: 'float' },
        expm1: { label: '__expm1', params: [{ type: 'double' }], ret: 'float' },
        log: { label: '__log', params: [{ type: 'double' }], ret: 'float' },
        logf: { label: '__log', params: [{ type: 'float' }], ret: 'float' },
        log2: { label: '__log2', params: [{ type: 'double' }], ret: 'float' },
        log10: { label: '__log10', params: [{ type: 'double' }], ret: 'float' },
        log1p: { label: '__log1p', params: [{ type: 'double' }], ret: 'float' },
        sin: { label: '__sin', params: [{ type: 'double' }], ret: 'float' },
        sinf: { label: '__sin', params: [{ type: 'float' }], ret: 'float' },
        cos: { label: '__cos', params: [{ type: 'double' }], ret: 'float' },
        cosf: { label: '__cos', params: [{ type: 'float' }], ret: 'float' },
        tan: { label: '__tan', params: [{ type: 'double' }], ret: 'float' },
        tanf: { label: '__tan', params: [{ type: 'float' }], ret: 'float' },
        asin: { label: '__asin', params: [{ type: 'double' }], ret: 'float' },
        acos: { label: '__acos', params: [{ type: 'double' }], ret: 'float' },
        atan: { label: '__atan', params: [{ type: 'double' }], ret: 'float' },
        atan2: { label: '__atan2', params: [{ type: 'double' }, { type: 'double' }], ret: 'float' },
        atan2f: { label: '__atan2', params: [{ type: 'float' }, { type: 'float' }], ret: 'float' },
        sinh: { label: '__sinh', params: [{ type: 'double' }], ret: 'float' },
        cosh: { label: '__cosh', params: [{ type: 'double' }], ret: 'float' },
        tanh: { label: '__tanh', params: [{ type: 'double' }], ret: 'float' },
        asinh: { label: '__asinh', params: [{ type: 'double' }], ret: 'float' },
        acosh: { label: '__acosh', params: [{ type: 'double' }], ret: 'float' },
        atanh: { label: '__atanh', params: [{ type: 'double' }], ret: 'float' },
        pow: { label: '__pow', params: [{ type: 'double' }, { type: 'double' }], ret: 'float' },
        powf: { label: '__pow', params: [{ type: 'float' }, { type: 'float' }], ret: 'float' },
        hypot: { label: '__hypot', params: [{ type: 'double' }, { type: 'double' }], ret: 'float' },
        cbrt: { label: '__cbrt', params: [{ type: 'double' }], ret: 'float' },
        fmin: { label: '__fmin', params: [{ type: 'double' }, { type: 'double' }], ret: 'float' },
        fmax: { label: '__fmax', params: [{ type: 'double' }, { type: 'double' }], ret: 'float' },
        modf: { label: '__modf', params: [{ type: 'double' }, { type: 'double*' }], ret: 'float' },
        copysign: { label: '__copysign', params: [{ type: 'double' }, { type: 'double' }], ret: 'float' },
        copysignf: { label: '__copysign', params: [{ type: 'float' }, { type: 'float' }], ret: 'float' },
        signbit: { label: '__signbit', params: [{ type: 'double' }], ret: 'int' },
        isnan: { label: '__isnan', params: [{ type: 'double' }], ret: 'int' },
        isinf: { label: '__isinf', params: [{ type: 'double' }], ret: 'int' },
        isfinite: { label: '__isfinite', params: [{ type: 'double' }], ret: 'int' },
        abort: { label: '__abort', params: [], ret: 'int' },
        exit: { label: '__exit', params: [{ type: 'int' }], ret: 'int' },
});

/** Runtime libc entry for `name`, or undefined. */
function runtimeLibc(name) {
  return RUNTIME_LIBC[name];
}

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
    // collide when a specialization is registered while emitting.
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
    // Expression type/class inference is recursive and a left-nested operator
    // chain (`+1 +1 +1 ...`) otherwise re-analyses every prefix exponentially.
    // Results are stable for the duration of one function's emission, so cache
    // them per function node.
    /** @type {WeakMap<object, WeakMap<object, string>>} */
    this.exprTypeCache = new WeakMap();
    // Overload ranking asks for the same argument descriptors repeatedly; on a
    // big program the uncached recursive walk is exponential.
    /** @type {WeakMap<object, WeakMap<object, any>>} */
    this.exprDescCache = new WeakMap();
    /** @type {WeakMap<object, WeakMap<object, string|null>>} */
    this.objectClassCache = new WeakMap();
    // Bare-name method lookup is a fallback for legacy Java/Kotlin-style
    // unqualified calls. Scanning every registered function per call made large
    // C++ builds quadratic, so keep a name -> methods index instead.
    /** @type {Map<string, any[]>|null} */
    this.methodNameIndex = null;
    /** @type {Map<string, any[]>} */
    this.findMethodCache = new Map();
  }

  /**
   * Resolve `std::numeric_limits<T>::min()/max()` and an alias of that type
   * (`using limits = std::numeric_limits<int32_t>; limits::min()`).
   * Returns the constant value or null when the chain is not a limits use.
   * @param {string[]} chain @param {Fn} fn
   * @returns {number|bigint|null}
   */
  numericLimitsConstant(chain, fn) {
    const last = chain[chain.length - 1];
    if (!NUMERIC_LIMITS_MEMBERS.has(last)) return null;
    let type = null;
    for (let i = 0; i < chain.length - 1; i++) {
      const part = String(chain[i]);
      let m = part.match(/numeric_limits\s*<\s*(.+?)\s*>$/);
      if (m) { type = m[1]; break; }
      const alias = fn && fn.typeAliases && fn.typeAliases.get(part);
      if (alias) {
        m = String(alias).match(/numeric_limits\s*<\s*(.+?)\s*>$/);
        if (m) { type = m[1]; break; }
      }
    }
    if (!type) return null;
    type = type.replace(/\b(?:const|volatile)\b/g, '').replace(/\s+/g, '');
    const isFloat = /^(?:float|double|longdouble)$/.test(type);
    if (isFloat) {
      const bits = type === 'float' ? 32 : 64;
      switch (last) {
        case 'infinity': return bits === 32 ? 0x7f800000 : 0x7ff0000000000000n;
        case 'quiet_NaN': return bits === 32 ? 0x7fc00000 : 0x7ff8000000000000n;
        case 'signaling_NaN': return bits === 32 ? 0x7f800001 : 0x7ff0000000000001n;
        case 'epsilon': return bits === 32 ? 1.1920928955078125e-7 : 2.220446049250313e-16;
        case 'max': return bits === 32 ? 3.4028234663852886e38 : 1.7976931348623157e308;
        case 'min':
        case 'lowest': return bits === 32 ? -3.4028234663852886e38
          : -1.7976931348623157e308;
        default: return null;
      }
    }
    const unsigned = /^(?:u|uint|unsigned|size_t|uintptr_t|u?int(?:8|16|32|64)_t$)/.test(type) &&
      !/^int/.test(type);
    let bits = 32;
    const wm = type.match(/(?:int|uint)(8|16|32|64)_t/);
    if (wm) bits = Number(wm[1]);
    else if (/64|size_t|uintptr_t|intptr_t|ptrdiff_t|longlong|long/.test(type)) bits = 64;
    if (/char$/.test(type) && !/wchar_t/.test(type)) bits = 8;
    else if (/short/.test(type)) bits = 16;
    const maxVal = (1n << BigInt(bits)) - 1n;
    const signedMax = (1n << BigInt(bits - 1)) - 1n;
    const signedMin = -(1n << BigInt(bits - 1));
    switch (last) {
      case 'max': return unsigned ? maxVal : signedMax;
      case 'min': return unsigned ? 0n : signedMin;
      case 'lowest': return unsigned ? 0n : signedMin;
      default: return null;
    }
  }

  /**
   * Lower GCC bit-manipulation and memory builtins. These appear in inline
   * helpers (zlib's compare256.h, V8's bit helpers) and have an exact x86_64
   * encoding, so there is no need to pull in a library function.
   * @param {any} e @param {Fn} fn @returns {string}
   */
  emitBuiltin(e, fn) {
    const a = this.a;
    const name = String(e.name || '');
    const args = e.args || [];
    const one = () => {
      if (args.length !== 1) {
        throw new CompileError(`${name} takes one argument`, e);
      }
      this.expr(args[0], fn);
    };
    const call = (label, ret) => {
      this.emitArgs(args, [], fn);
      a.bl(label);
      this.emitStackCleanup();
      return ret;
    };
    switch (name) {
      case '__builtin_ctz':
      case '__builtin_ctzl':
      case '__builtin_ctzll':
        one(); a.emit(ctz(0, 0)); return 'int';
      case '__builtin_clz':
      case '__builtin_clzl':
      case '__builtin_clzll': {
        one(); a.emit(clz(0, 0));
        a.movImm(1, name.endsWith('ll') ? 63 : 31);
        a.emit(subReg(0, 1, 0));
        return 'int';
      }
      case '__builtin_popcount':
      case '__builtin_popcountl':
      case '__builtin_popcountll':
        one(); a.emit(popcount(0, 0)); return 'int';
      case '__builtin_bswap64':
        one(); a.emit(bswap64(0)); return 'int';
      case '__builtin_bswap32':
        one(); a.emit(bswap64(0)); a.movImm(1, 32); a.emit(lsrv(0, 0, 1));
        return 'int';
      case '__builtin_bswap16':
        one(); a.emit(bswap64(0)); a.movImm(1, 48); a.emit(lsrv(0, 0, 1));
        return 'int';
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
      case '__builtin_memcpy': return call('__memcpy', 'int');
      case '__builtin_memmove': return call('__memmove', 'int');
      case '__builtin_memset': return call('__memset', 'int');
      case '__builtin_memcmp': return call('__memcmp', 'int');
      case '__builtin_strlen': return call('__strlen', 'int');
      default:
        if (this.strict) {
          throw new CompileError(`builtin '${name}' is not implemented`, e);
        }
        a.movImm(0, 0);
        return 'int';
    }
  }

  /**
   * Lower the small set of C++ atomic builtins used by V8 headers. The
   * generated program is single-threaded, so plain load/store semantics are
   * enough; the memory-order arguments are ignored.
   * @param {string} name @param {any[]} args @param {Fn} fn
   * @returns {boolean} true when the call was lowered
   */
  emitAtomicIntrinsic(name, args, fn) {
    const a = this.a;
    const m = String(name).match(/^atomic_(load|store|exchange|compare_exchange(?:_strong|_weak)?|fetch_(add|sub|and|or|xor))_explicit$/);
    if (!m) return false;
    const list = args || [];
    const op = m[1];
    // Memory-order arguments have no runtime value; only evaluate operands.
    const operandCount = op === 'load' ? 1
      : (op === 'store' || op === 'exchange' || op.startsWith('fetch_')) ? 2
        : 3;
    const nreg = this.emitArgs(list.slice(0, operandCount), [], fn);
    for (let i = nreg - 1; i >= 0; i--) a.emit(ldrPost(i, 31, 16));
    if (op === 'load') {
      a.emit(ldr(0, 0, 0));
    } else if (op === 'store') {
      a.emit(str(1, 0, 0));
      a.movImm(0, 0);
    } else if (op === 'exchange') {
      a.emit(ldr(9, 0, 0));
      a.emit(str(1, 0, 0));
      a.emit(movReg(0, 9));
    } else if (op.startsWith('compare_exchange')) {
      // args: ptr, expected*, desired. Update expected* on failure.
      const done = this.label('acx');
      const end = this.label('acxend');
      a.emit(ldr(9, 0, 0));
      a.emit(ldr(10, 1, 0));
      a.emit(cmpReg(9, 10));
      a.bcond(COND.NE, done);
      a.emit(str(2, 0, 0));
      a.movImm(0, 1);
      a.b(end);
      a.label(done);
      a.emit(str(9, 1, 0));
      a.movImm(0, 0);
      a.label(end);
    } else {
      a.emit(ldr(9, 0, 0));
      if (op === 'fetch_add') a.emit(addReg(10, 9, 1));
      else if (op === 'fetch_sub') a.emit(subReg(10, 9, 1));
      else if (op === 'fetch_and') a.emit(andReg(10, 9, 1));
      else if (op === 'fetch_or') a.emit(orrReg(10, 9, 1));
      else a.emit(eorReg(10, 9, 1));
      a.emit(str(10, 0, 0));
      a.emit(movReg(0, 9));
    }
    this.emitStackCleanup();
    return true;
  }

  /** Find an enum declaration from a (possibly qualified) type spelling. */

  enumDeclForType(type) {
    if (!this.enumDecls) return null;
    const base = this.baseTypeName(type).replace(/\s*::\s*/g, '::');
    if (this.enumDecls.has(base)) return this.enumDecls.get(base);
    const short = base.replace(/^.*::/, '').trim();
    return short && this.enumDecls.has(short) ? this.enumDecls.get(short) : null;
  }

  emitGlobalInit() {
    if (!this.globalOrder.length) return;
    const a = this.a;
    const fn = new Fn({ name: '__global_init', owner: null });
    this.fn = fn;
    a.label('__global_init');
    a.emit(stpPre(29, 30, 31, -16));
    a.emit(addImm(29, 31, 0));
    const frameAt = a.bytes.length;
    a.emit(subImm(31, 31, 0));

    for (const g of this.globalOrder) {
      const d = g.decl;
      if (debug('TRACE_PHASES')) {
        process.stderr.write(`GLOBAL ${g.name} type=${g.type} arr=${!!d.isArray} init=${d.init && d.init.kind} line=${d.line}\n`);
      }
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
        else {
          this.coerce(t, 'int');
          this.truncToType(d.rawType || d.type);
        }
      } else {
        continue; // zeroed by mmap
      }
      this.storeGlobal(g);
    }

    a.emit(addImm(31, 29, 0));
    a.emit(ldpPost(29, 30, 31, 16));
    a.emit(ret());
    const frame = align(8 * Math.max(1, fn.slotCount), 16);
    a.patchSubImm(frameAt, 31, frame);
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
    a.emit(stur(0, 29, -8 * (slot + 1)));
    const ctor = ctorOverride || this.fns.get(ctorName);
    if (debug('DEBUG_CONV')) {
      this._ctorDepth = (this._ctorDepth || 0) + 1;
      process.stderr.write(`CTOR[${this._ctorDepth}] ${className} -> ${ctorName} params=${JSON.stringify((ctor && ctor.params || []).map((p) => p.type))} args=${JSON.stringify((args || []).map((a) => a && a.kind))}\n`);
      if (this._ctorDepth > 40) throw new Error('ctor recursion');
    }
    try {
      this.emitArgs(args || [], ctor && ctor.params, fn,
        { kind: 'var', name: slotName });
    } finally {
      if (debug('DEBUG_CONV')) this._ctorDepth--;
    }
    a.bl(ctorName);
    this.emitStackCleanup();
    a.emit(ldur(0, 29, -8 * (slot + 1)));       // x0 = object pointer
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
    if (debug('DEBUG_COPY') && args && args.length === 1) {
      const at = this.exprType(args[0], fn);
      process.stderr.write('ALLOCCTOR cls=' + className + ' argtype=' + at + ' vcn=' + this.valueClassName(at) +
        ' ctor=' + this.resolveCtorSymbol(className, args, fn) + ' in ' + (fn.owner || '') + '::' + fn.name + '\n');
    }
    if (!ctorOverride && args && args.length === 1 &&
        this.isClassValueExpr(args[0], fn) &&
        this.objectClass(args[0], fn) === className &&
        !this.resolveCtorSymbol(className, args, fn)) {
      if (debug('DEBUG_COPY')) {
        process.stderr.write('IMPLICITCOPY ' + className + ' argtype=' + this.exprType(args[0], fn) + ' in ' + (fn.owner || '') + '::' + fn.name + '\n');
      }
      this.expr(args[0], fn);
      const src = fn.alloc(`__copysrc${this.labelSeq++}`, 'int');
      a.emit(stur(0, 29, -8 * (src + 1)));
      this.emitAllocateInstance(className, fn);
      const dst = fn.alloc(`__copydst${this.labelSeq++}`, 'int');
      a.emit(stur(0, 29, -8 * (dst + 1)));
      this.emitDeepCopyInto(className, dst, src, fn);
      a.emit(ldur(0, 29, -8 * (dst + 1)));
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
    a.emit(stur(0, 29, -8 * (objSlot + 1)));
    for (const f of fields) {
      const shape = this.memberArrayShape(f, className);
      const off = this.classFieldOffset(className, f.name);
      a.movImm(0, shape.total * shape.elemSize + shape.elemSize);
      a.bl('__malloc');
      const arrSlot = fn.alloc(`__arr${this.labelSeq++}`, 'int');
      a.emit(stur(0, 29, -8 * (arrSlot + 1)));
      if (shape.elemClass) {
        for (let i = 0; i < shape.total; i++) {
          a.emit(ldur(0, 29, -8 * (arrSlot + 1)));
          if (i > 0) a.emit(addImm(0, 0, i * shape.elemSize));
          this.emitVtableInit(shape.elemClass);
          this.emitInitClassFields(shape.elemClass, fn);
          this.emitInitMemberArrays(shape.elemClass, fn);
          if (this.classHasUserCtor(shape.elemClass)) {
            this.emitCallCtor(shape.elemClass, [], fn);
          }
        }
      } else {
        // Value-initialise the whole array first; a brace initialiser then
        // overwrites the leading elements, exactly like C++ (`{false}`).
        const isCharElem = this.isCharElemDecl(f.rawType || f.type);
        const ew = this.elemStorageWidth(f.rawType || f.type);
        a.emit(ldur(0, 29, -8 * (arrSlot + 1)));
        a.movImm(2, 0);
        for (let i = 0; i < shape.total; i++) {
          if (isCharElem) a.emit(strb(2, 0, i));
          else this.emitElemStore(2, 0, i * shape.elemSize, ew);
        }
        const init = f.init;
        if (init && init.kind === 'str' && isCharElem) {
          const bytes = [...String(init.value || '')];
          a.emit(ldur(0, 29, -8 * (arrSlot + 1)));
          const reg = 2;
          for (let i = 0; i < bytes.length && i < shape.count; i++) {
            a.movImm(reg, bytes[i].codePointAt(0));
            a.emit(strb(reg, 0, i));
          }
        } else if (init && init.kind === 'arrayinit') {
          const items = init.elems || init.items || [];
          for (let i = 0; i < items.length && i < shape.count; i++) {
            if (items[i] && items[i].kind === 'arrayinit') {
              throw new CompileError(
                `nested initializer for member array '${f.name}' is not supported`, f);
            }
            this.expr(items[i], fn);
            this.truncToType(f.rawType || f.type);
            a.emit(ldur(1, 29, -8 * (arrSlot + 1)));
            if (isCharElem) a.emit(strb(0, 1, i));
            else this.emitElemStore(0, 1, i * shape.elemSize, ew);
          }
        } else if (init) {
          throw new CompileError(
            `unsupported initializer on member array '${f.name}'`, f);
        }
      }
      a.emit(ldur(0, 29, -8 * (objSlot + 1)));
      a.emit(ldur(1, 29, -8 * (arrSlot + 1)));
      a.emit(str(1, 0, off));
    }
    a.emit(ldur(0, 29, -8 * (objSlot + 1)));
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
      throw new CompileError(
        `recursive class-valued field while initialising ${className}`);
    }
    const objSlot = fn.alloc(`__obj${this.labelSeq++}`, 'int');
    a.emit(stur(0, 29, -8 * (objSlot + 1)));
    for (const f of fields) {
      a.emit(ldur(0, 29, -8 * (objSlot + 1)));
      a.emit(strPre(0, 31, -16));           // preserve parent across allocation
      this.emitAllocAndCtor(this.valueClassName(f.type), [], fn);
      a.emit(ldrPost(1, 31, 16));           // x1 = parent
      a.emit(str(0, 1, this.classFieldOffset(className, f.name)));
    }
    a.emit(ldur(0, 29, -8 * (objSlot + 1)));
    this._initDepth--;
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
      // Union members are inline aliasing storage; a plain word copy moves
      // them, so they are not treated as out-of-line child pointers.
      if (!f.isArray && this.valueClassName(f.type) &&
          !this.isUnionClass(this.valueClassName(f.type))) {
        classOffsets.add(this.classFieldOffset(className, f.name));
      }
    }
    const words = Math.ceil(this.instanceSize(className) / 8);
    a.emit(ldur(0, 29, -8 * (dstSlot + 1)));
    a.emit(ldur(1, 29, -8 * (srcSlot + 1)));
    for (let i = 0; i < words; i++) {
      if (classOffsets.has(i * 8)) continue;
      a.emit(ldr(2, 1, i * 8));
      a.emit(str(2, 0, i * 8));
    }
    for (const f of fields) {
      if (f.isArray) {
        const shape = this.memberArrayShape(f, className);
        const off = this.classFieldOffset(className, f.name);
        // Allocate fresh storage and copy every element, exactly like C++
        // copies an array member (pointer elements stay shallow pointers).
        a.movImm(0, shape.total * shape.elemSize + shape.elemSize);
        a.bl('__malloc');
        const da = fn.alloc(`__da${this.labelSeq++}`, 'int');
        a.emit(stur(0, 29, -8 * (da + 1)));
        a.emit(ldur(1, 29, -8 * (srcSlot + 1)));
        const sa = fn.alloc(`__sa${this.labelSeq++}`, 'int');
        a.emit(ldr(1, 1, off));
        a.emit(stur(1, 29, -8 * (sa + 1)));
        a.emit(ldur(2, 29, -8 * (dstSlot + 1)));
        a.emit(ldur(0, 29, -8 * (da + 1)));
        a.emit(str(0, 2, off));
        if (shape.elemClass) {
          for (let i = 0; i < shape.total; i++) {
            a.emit(ldur(0, 29, -8 * (da + 1)));
            if (i > 0) a.emit(addImm(0, 0, i * shape.elemSize));
            const ds = fn.alloc(`__dc${this.labelSeq++}`, 'int');
            a.emit(stur(0, 29, -8 * (ds + 1)));
            a.emit(ldur(1, 29, -8 * (sa + 1)));
            if (i > 0) a.emit(addImm(1, 1, i * shape.elemSize));
            const ss = fn.alloc(`__sc${this.labelSeq++}`, 'int');
            a.emit(stur(1, 29, -8 * (ss + 1)));
            this.emitDeepCopyInto(shape.elemClass, ds, ss, fn);
          }
        } else {
          a.emit(ldur(0, 29, -8 * (da + 1)));
          a.emit(ldur(1, 29, -8 * (sa + 1)));
          for (let i = 0; i < shape.total; i++) {
            a.emit(ldr(2, 1, i * 8));
            a.emit(str(2, 0, i * 8));
          }
        }
        continue;
      }
      const cls = this.valueClassName(f.type);
      if (!cls || this.isUnionClass(cls)) continue;
      const off = this.classFieldOffset(className, f.name);
      a.emit(ldur(0, 29, -8 * (dstSlot + 1)));
      a.emit(ldr(0, 0, off));
      const ds = fn.alloc(`__dc${this.labelSeq++}`, 'int');
      a.emit(stur(0, 29, -8 * (ds + 1)));
      a.emit(ldur(1, 29, -8 * (srcSlot + 1)));
      a.emit(ldr(1, 1, off));
      const ss = fn.alloc(`__sc${this.labelSeq++}`, 'int');
      a.emit(stur(1, 29, -8 * (ss + 1)));
      this.emitDeepCopyInto(cls, ds, ss, fn);
    }
  }

  /**
   * Static type of an expression. The shared implementation resolves user
   * functions only; a freestanding-runtime call (`trunc`, `sqrt`, ...) has no
   * declaration, so without this hook `double x = trunc(v)` would look like
   * an int-to-float conversion of the raw bits.
   * @param {any} e @param {Fn} fn
   */
  exprTypeUncached(e, fn) {
    if (e && e.kind === 'call' && this.program && this.program.lang === 'cpp') {
      const callee = e.callee;
      if (callee && callee.kind === 'var' && !this.candidatesFor(null, callee.name).length &&
          !(fn.owner && this.candidatesFor(fn.owner, callee.name).length)) {
        const entry = runtimeLibc(callee.name);
        if (entry) {
          if (entry.ret === 'float') return 'float';
          if (entry.ret === 'ptr' || entry.ret === 'string') return 'ptr';
          return 'int';
        }
      }
    }
    return super.exprTypeUncached(e, fn);
  }

  run(program) {
    const a = this.a;
    this.program = program;
    this.macros = program.macros instanceof Set ? program.macros : new Set(program.macros || []);
    /** @type {Map<string,string>} */
    this.globalTypeAliases = program.typeAliases instanceof Map
      ? program.typeAliases : new Map(Object.entries(program.typeAliases || {}));
    this.templateAliases = program.templateAliases instanceof Map
      ? program.templateAliases
      : new Map(Object.entries(program.templateAliases || {}));
    /** @type {Set<string>} Function-pointer typedef aliases. */
    this.fnPtrTypes = program.fnPtrTypes instanceof Set
      ? program.fnPtrTypes : new Set(program.fnPtrTypes || []);
    const trace = (msg) => { if (debug('TRACE_PHASES')) process.stderr.write(`PHASE ${msg}\n`); };

    // Layout must be known before globals are sized/initialised and before any
    // code that references fields or vtables is emitted.
    trace('layout');
    this.buildClassLayout(program);
    trace('layout done');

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

    // One scratch byte for the runtime's AVX-512 feature probe (__rt_init);
    // the wide -> ZMM memory routines read it before taking their fast paths.
    // UEFI firmware does not guarantee ZMM state is enabled, so the probe and
    // the ZMM paths are compiled out for EFI images.
    const zmmFlagAddr = this.uefi
      ? undefined : this.dataVaddr + this.pool.scratch(1);

    // UEFI entry state: the firmware passes ImageHandle/SystemTable, and the
    // Boot Services runtime needs the SystemTable pointer for every call.
    let uefiCfg;
    if (this.uefi) {
      this.imageHandleOff = this.pool.scratch(8);
      this.systemTableOff = this.pool.scratch(8);
      uefiCfg = {
        imageHandleAddr: this.dataVaddr + this.imageHandleOff,
        systemTableAddr: this.dataVaddr + this.systemTableOff,
      };
    }

    // Reserve storage for every global variable.
    trace('globals');
    this.setupGlobals(program);
    trace(`globals done (${this.globalOrder.length})`);

    // Run global constructors/initialisers before main.
    trace('global-init');
    this.emitGlobalInit();
    trace('global-init done');

    // Entry stub - record its offset
    const startOffset = a.bytes.length;
    a.label('__start');

    // Set up stack frame for __start
    a.emit(stpPre(29, 30, 31, -16));
    a.emit(addImm(29, 31, 0));

    if (this.uefi) {
      // Microsoft x64 ABI: ImageHandle in RCX (source 1), SystemTable in RDX
      // (source 2). Normalise into the internal argument registers before the
      // prologue work can clobber anything, then save both for later.
      a.emit(movReg(0, 1));
      a.emit(movReg(1, 2));
      a.addr(6, uefiCfg.imageHandleAddr);
      a.emit(str(0, 6, 0));
      a.addr(6, uefiCfg.systemTableAddr);
      a.emit(str(1, 6, 0));
    }

    // Initialize exception state
    a.emit(movz(28, 0));  // x28 = no exception

    // Load handler stack BASE address into x27 (stack grows upward)
    // handler stack is at dataVaddr + handlerStackOffset
    const handlerStackAddr = this.dataVaddr + handlerStackOffset;
    a.addr(27, handlerStackAddr);
    // x27 now points to the base of the handler stack (empty stack)

    // CPU feature probe (AVX-512 state -> __zmm_ok flag byte) so the runtime
    // memory routines know whether their wide paths can run. UEFI applications
    // stay on the scalar path: firmware does not guarantee XCR0 has ZMM state
    // enabled, and XGETBV would fault in that context.
    if (!this.uefi) a.bl('__rt_init');

    if (this.globalOrder.length) a.bl('__global_init');

    // At process entry the kernel left argc/argv on the initial stack. The
    // frame pointer still refers to it (rbp = initial_rsp - 8, the prologue
    // pushes only rbp), and global constructors may have clobbered argument
    // registers, so load the C entry point's arguments here, right before the
    // call.
    const entryMangled = this.entry.symbol || symbolName(this.entry.owner, this.entry.name);
    if (this.uefi) {
      // Firmware UEFI application: pass (ImageHandle, SystemTable) to main and
      // return main's EFI_STATUS to the caller. `sub rsp, 8` keeps the internal
      // callee entry alignment identical to the Linux path (rsp % 16 == 0).
      a.addr(0, uefiCfg.imageHandleAddr);
      a.emit(ldr(0, 0, 0));
      a.addr(1, uefiCfg.systemTableAddr);
      a.emit(ldr(1, 1, 0));
      a.emit(subImm(31, 31, 8));
      a.bl(entryMangled);
      if (this.retTypes.get(entryMangled) === 'void') a.movImm(0, 0);
      a.emit(addImm(31, 29, 0));
      a.emit(ldpPost(29, 30, 31, 16));
      a.emit(ret());
    } else {
      a.emit(ldr(0, 29, 8));        // x0 = argc
      a.emit(addImm(1, 29, 16));    // x1 = argv
      a.bl(entryMangled);
      if (this.retTypes.get(entryMangled) === 'void') a.movImm(0, 0);
      a.bl('__exit');
    }

    // Store the start offset for later use
    this.startOffset = startOffset;

    const emitted = new Set();
    let emittedCount = 0;
    const tEmit = Date.now();
    const slowFnMs = number('SLOW_FN');
    const totalToEmit = [...this.fns.values()].filter(
      (f) => !f.synthetic && !(f.templateParams && f.templateParams.length)).length;
    for (const f of this.fns.values()) {
      if (f.synthetic || emitted.has(f)) continue;
      // Function templates have no concrete types yet; they are emitted on
      // demand as specializations when a call site infers their arguments.
      if (f.templateParams && f.templateParams.length) continue;
      emitted.add(f);
      emittedCount++;
      if (debug('TRACE_FN')) process.stderr.write(`FN ${emittedCount} ${f.owner || ''}::${f.name} line=${f.line} params=${(f.params||[]).map((p)=>p&&p.type).join(',')}\n`);
      if (this.report && (emittedCount % 500 === 0 || emittedCount === totalToEmit)) {
        this.report(`codegen: emitted ${emittedCount}/${totalToEmit} functions, ` +
          `${Date.now() - tEmit} ms`);
      }
      const wordStart = a.bytes.length;
      const fixStart = a.fixups.length;
      const fnStart = slowFnMs ? Date.now() : 0;
      try {
        this.emitFunction(f);
      } catch (e) {
        // Strict mode refuses to replace a function body with `return 0`.
        // Permissive mode keeps the old best-effort behavior for experiments.
        if (!(e instanceof CompileError) || !this.program || this.program.lang !== 'cpp' || this.strict) throw e;
        a.bytes.length = wordStart;
        a.fixups.length = fixStart;
        const fname = f.symbol || symbolName(f.owner, f.name);
        a.labels.set(fname, a.bytes.length);
        this.emitStubFunction();
        this.stubbed.push({ name: fname, reason: e.message });
        if (debug('DEBUG_STUB')) {
          process.stderr.write(`STUB ${fname} :: ${e.message}\n${String(e.stack || '').split('\n').slice(1, 8).join('\n')}\n`);
        }
      }
      if (slowFnMs) {
        const ms = Date.now() - fnStart;
        if (ms >= slowFnMs) {
          process.stderr.write(`SLOWFN ${emittedCount} ${ms}ms ${f.owner || ''}::${f.name} line=${f.line}\n`);
        }
      }
    }

    // Now patch vtable entries with actual function addresses
    this.patchVtables();

    // The allocator's data (bump/end words and the free-list buckets) is only
    // reserved when the program can actually allocate. The decision is made
    // after the program is emitted, so a pure-compute image carries neither
    // the allocator code nor its arena metadata.
    const allocatorLabels = new Set([
      '__malloc', '__calloc', '__realloc', '__free', '__strdup',
    ]);
    const needsAllocator = a.fixups.some(
      (fixup) => fixup.label && allocatorLabels.has(fixup.label));
    let heapMetaAddr;
    let freeAddr;
    if (needsAllocator) {
      // Bump-heap metadata {bump, end}: two file-backed words the ELF writer
      // patches with the BSS-tail arena base/limit, so __malloc needs no mmap
      // until the arena is exhausted. MSR_ARENA=0 disables the arena.
      const arena = env('ARENA');
      const arenaBytes = arena ? parseArenaBytes(arena) : (1 << 20);
      this.heapMetaOff = this.pool.scratch(16);
      heapMetaAddr = this.dataVaddr + this.heapMetaOff;
      this.heapBytes = Math.max(0, arenaBytes | 0);
      // Exact-size free-list bucket heads (1024 words = 8 KiB): __free pushes
      // whole blocks here, __malloc pops them for matching rounded sizes, so
      // churned memory is reused instead of growing the arena forever.
      // MSR_NO_FREELIST=1 keeps the arena-only behavior.
      if (this.heapBytes > 0 && !flag('NO_FREELIST')) {
        this.freeOff = this.pool.scratch(8192);
        freeAddr = this.dataVaddr + this.freeOff;
      }
    } else {
      this.heapMetaOff = -1;
      this.heapBytes = 0;
    }

    // Emit the freestanding runtime last. It is split into named regions, so
    // after the program has been emitted we know exactly which helpers are
    // reachable and drop the rest (a pure-compute binary keeps no allocator,
    // stdio, file or socket code). Labels resolve at finalize, so the runtime
    // does not need to precede its callers.
    trace('runtime');
    const runtimeStart = a.bytes.length;
    emitRuntime(a, zmmFlagAddr, heapMetaAddr, freeAddr,
      uefiCfg ? { uefi: true, ...uefiCfg } : undefined);
    a.compactRegions(runtimeStart);
    trace('runtime done');
  }

  // --- statements ----------------------------------------------------------

  /** Diagnostic hook for an unresolved member assignment. */
  reportUnknownMember(s, fn) {
    if (!debug('DEBUG_MEMBER')) return;
    if (s.target.object && s.target.object.name) {
      const g = this.globals.get(s.target.object.name);
      console.log('[keys]', [...this.globals.keys()].join(','), '| classes:', [...this.classFields.keys()].join(','));
      console.log('[memberfail]', s.target.object.name, 'g=', g ? JSON.stringify({type: g.type, cls: g.cls, elemClass: g.elemClass, declType: g.decl && g.decl.type, isArray: g.decl && g.decl.isArray}) : 'MISSING', 'base=', this.baseTypeName(g && g.decl ? (g.decl.type || '') : ''), 'hasS=', s.target.object.name && this.classFields.has(this.baseTypeName((g && g.decl && g.decl.type) || '')));
    } else {
      console.log('[memberfail] obj=', JSON.stringify(s.target.object));
    }
  }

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
      else this.truncToType(v.rawType);
      a.emit(stur(0, 29, base));
      return;
    }

    if (s.op === '++' || s.op === '--') {
      a.emit(ldur(0, 29, base));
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
        this.truncToType(v.rawType);
      }
      a.emit(stur(0, 29, base));
      return;
    }

    const op = s.op.slice(0, -1);
    if (v.type === 'float') {
      const vt = this.exprType(s.value, fn);
      a.emit(ldur(0, 29, base));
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
      a.emit(stur(0, 29, base));
      return;
    }
    if (v.type === 'string') {
      // `char*` word arithmetic (`p += 1` in C): the word *is* the address; the
      // char element size is 1, so no scaling.
      if (op === '+' || op === '-') {
        a.emit(ldur(0, 29, base));
        a.emit(strPre(0, 31, -16));
        this.expr(s.value, fn);
        a.emit(movReg(1, 0));
        a.emit(ldrPost(0, 31, 16));
        this.arith(op, s);
        a.emit(stur(0, 29, base));
        return;
      }
      throw new CompileError(`'${s.op}' on a string is not supported`, s);
    }
    a.emit(ldur(0, 29, base));
    a.emit(strPre(0, 31, -16));
    this.expr(s.value, fn);
    a.emit(movReg(1, 0));
    a.emit(ldrPost(0, 31, 16));
    if ((v.type === 'ptr' || v.elemClass) && (op === '+' || op === '-')) {
      a.movImm(2, this.incrementStep(v));
      a.emit(mul(1, 1, 2));
    }
    this.arith(op, s);
    this.truncIntResult(s, fn);
    a.emit(stur(0, 29, base));
  }  /**
   * Address of a struct-valued member, allocating the child object the first
   * time it is used. Classes are represented out of line, but C code allocates
   * the parent with a raw allocator and then writes `parent.child.field`
   * directly, so the child pointer starts out null.
   * @param {any} e @param {Fn} fn
   */
  ensureMemberObjectAddress(e, fn) {
    if (debug('TRACE_MEMBER')) {
      const fnName = fn && fn.name ? fn.name : '?';
      const cls0 = this.objectClass(e.object, fn);
      const raw0 = cls0 ? this.classFieldRawType(cls0, e.name) : '?';
      const off0 = cls0 ? this.classFieldOffset(cls0, e.name) : '?';
      const type0 = cls0 ? (this.classFieldInfo(cls0, e.name) || {}).type : '?';
      const isarr0 = cls0 ? !!(this.classFieldInfo(cls0, e.name) || {}).isArray : false;
      process.stderr.write(`MEMALLOC fn=${fnName} cls=${cls0} field=${e.name} type=${type0} isArray=${isarr0} off=${off0} obj=${e.object && e.object.kind}\n`);
      if (env('TRACE_MEMBER') === 'dump') {
        for (const [k, fields] of this.classFields) {
          if (k === cls0) {
            process.stderr.write(`MEMFIELDS ${k} size=${this.instanceSize(k)} ` + fields.map((f) => `${f.name}:${f.type}|${f.rawType}|arr=${!!f.isArray}@${this.classFieldOffset(k, f.name)}`).join(' ') + '\n');
          }
        }
      }
    }
    const a = this.a;
    const cls = this.objectClass(e.object, fn);
    const raw = cls ? this.classFieldRawType(cls, e.name) : null;
    const child = raw ? this.valueClassName(raw) : null;
    const off = cls ? this.classFieldOffset(cls, e.name) : -1;
    if (!child || off < 0) { this.expr(e, fn); return; }
    if (this.isUnionClass(child)) {
      // A union-valued member aliases a word inside its parent; unlike an
      // out-of-line class member there is no child pointer to materialise,
      // and the inline storage address is the object address itself.
      this.objectAddress(e.object, fn);
      if (off > 0) a.emit(addImm(0, 0, off));
      return;
    }
    this.objectAddress(e.object, fn);
    if (off > 0) a.emit(addImm(0, 0, off));
    const slot = fn.alloc(`__moff${this.labelSeq++}`, 'ptr');
    a.emit(stur(0, 29, -8 * (slot + 1)));
    a.emit(ldr(0, 0, 0));
    const have = this.label('mhave');
    a.emit(cmpImm(0, 0));
    a.bcond(COND.NE, have);
    this.emitAllocAndCtor(child, [], fn);
    a.emit(ldur(1, 29, -8 * (slot + 1)));
    a.emit(str(0, 1, 0));
    a.label(have);
  }

  /**
   * Infer the class name of an object expression (used for field lookup).
   * @param {any} e @param {Fn} fn
   * @returns {string|null}
   */
  objectClass(e, fn) {
    if (!e || !fn || typeof e !== 'object') return this.objectClassUncached(e, fn);
    let cache = this.objectClassCache.get(fn);
    if (!cache) { cache = new WeakMap(); this.objectClassCache.set(fn, cache); }
    if (cache.has(e)) return cache.get(e);
    const cls = this.objectClassUncached(e, fn);
    cache.set(e, cls);
    return cls;
  }

  objectClassUncached(e, fn) {
    if (!e) return null;
    if (e.kind === 'new' && e.type) return e.type;
    if (e.kind === 'var') {
      const v = fn.lookup(e.name);
      if (v && v.class) return v.class;
      if (v && v.elemClass) return v.elemClass;
      // A local/parameter declared with an alias to a class template
      // specialization (`ExternalPointerTagRange` ->
      // `TagRange<ExternalPointerTag>`) is a class value too.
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
    if (e.kind === 'index') {
      // A class container's `operator[]` declares the element type, which is
      // how `vector<T>[i].field` resolves T.
      const container = this.objectClass(e.object, fn);
      if (container && this.isClassValueExpr(e.object, fn)) {
        const ops = this.findMethodCandidates(container, 'operator[]');
        if (ops.length) {
          const op = ops[0];
          const inner = op.retType ? stripRefType(op.retType) : null;
          const cls = inner
            ? (this.pointerClassName(inner) || this.valueClassName(inner))
            : null;
          if (cls) return cls;
        }
      }
      return this.pointerClassOf(e.object, fn);
    }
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
      // A stream-insertion chain yields the stream object.
      if (e.op === '<<') {
        const stream = this.streamClassOf(e.left, fn);
        if (stream) return stream;
      }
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
      if (env('DEBUG_CALL') === '3') {
        process.stderr.write(`MEMBER ${cls} . ${e.name} raw=${raw} alias=${raw && this.globalTypeAliases && this.globalTypeAliases.get(raw)} res=${raw && this.resolveClassType(raw)} keys=${raw && [...this.classFields.keys()].filter((k) => k.includes('vector') && (raw.includes('Identifier') ? k.includes('Identifier') : k.includes('constType') || k.includes('const Type'))).slice(0, 6).join(' | ')}\n`);
      }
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
      if (raw0) {
        const raw = isRefType(raw0) ? stripRefType(raw0) : raw0;
        const cls = this.pointerClassName(raw) || this.valueClassName(raw);
        if (cls) return cls;
      }
      // Functional cast constructing a class value: `Double(kInfinity)`.
      // The call has no declared function to return a type, but the callee
      // spelling names a class, so member access on the temporary resolves
      // against that class.
      const calleeName = this.qualifiedExprName(e.callee);
      if (calleeName && !e.infix) {
        const spelling = e.templateArgs ? `${calleeName}${e.templateArgs}` : calleeName;
        return this.resolveClassType(this.canonicalBase(spelling));
      }
      return null;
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
            a.emit(ldur(0, 29, -8 * (v.slot + 1)));
            if (!v.class) {
              this.emitElemLoad(0, 0, 0, this.elemStorageWidth(v.refValueType || v.type));
            }
            return v.class ? 'int' : (v.refValueType || 'int');
          }
          a.emit(ldur(0, 29, -8 * (v.slot + 1)));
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
          const gen = this.generatedConstantFor(fn.owner, e.name);
          if (gen !== null) {
            a.movImm(0, gen);
            return 'int';
          }
        }
        if (this.enumValues && this.enumValues.has(e.name)) {
          a.movImm(0, this.enumValues.get(e.name));
          return 'int';
        }
        {
          const gg = this.generatedGlobalConstant(e.name);
          if (gg !== null) {
            a.movImm(0, gg);
            return 'int';
          }
        }
        // A static member function used as a value inside its own class
        // (`Pattern(MatchIdentifier)` in a member initializer) yields its
        // address just like a free function.
        if (this.isCpp()) {
          let methods = fn.owner
            ? this.findMethodCandidates(fn.owner, e.name).filter(
              (m) => m && m.mods && m.mods.includes('static'))
            : [];
          // Member initializers can be emitted while the active owner is the
          // class being constructed (e.g. `Pattern(...)` inside a
          // `TorqueGrammar` field initializer). Fall back to a unique static
          // method with this name anywhere in the program.
          if (!methods.length) {
            methods = this.lookupMethodCandidates(e.name).filter(
              (m) => m && m.mods && m.mods.includes('static'));
          }
          if (methods.length) {
            const target = methods.find(
              (c) => !(c.templateParams && c.templateParams.length)) || methods[0];
            a.addr(0, target.symbol || symbolName(target.owner, target.name));
            return 'ptr';
          }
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
          } else {
            // A `typedef struct Tag {...} Alias;` / `using` alias resolves to
            // the class registered under the tag name; `resolveClassType`
            // expands the alias chain (`canonicalBase`). This must be checked
            // before the plain-variable fallback, which would otherwise bind
            // the alias name to the unknown-variable width of 8
            // (`sizeof(z_stream)` in Z_SOLO builds).
            const cls = this.resolveClassType(typeText);
            if (cls) {
              n = this.instanceSize(cls);
            } else if (v || g) {
              // A plain scalar variable: `sizeof(int)` is 4 now, not a word.
              const raw = (v && (v.rawType || v.type)) ||
                (g && g.decl && (g.decl.rawType || g.decl.type)) || null;
              n = raw ? this.elemStorageWidth(raw) : 8;
            }
          }
        }
        a.movImm(0, n);
        return 'int';
      }
      case 'builtin':
        return this.emitBuiltin(e, fn);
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
          const rw = this.elemStorageWidth(refInner);
          this.emitElemLoad(0, 0, 0, rw);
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
            const info = this.classFieldInfo(cls, e.name);
            if (info && info.isArray) {
              // An array member decays to its storage pointer; allocate the
              // storage first when the parent came from a raw allocator.
              this.ensureMemberArrayAddress(e, fn);
              return 'ptr';
            }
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
              a.emit(stur(0, 29, -8 * (slot + 1)));
              a.emit(ldur(0, 29, -8 * (slot + 1)));
              if (poff > 0) a.emit(addImm(0, 0, poff));
              a.emit(ldr(0, 0, 0));
              return this.classFieldType(pointee, e.name);
            }
          }
        }
        // Scoped enum constant (`Color::RED`, `C::Type::A`).
        const qualifiedMember = this.qualifiedExprName(e);
        if (qualifiedMember && this.enumMemberTypes &&
            this.enumMemberTypes.has(qualifiedMember.replace(/\s*::\s*/g, '::'))) {
          const key = qualifiedMember.replace(/\s*::\s*/g, '::');
          if (this.enumValues.has(key)) {
            a.movImm(0, this.enumValues.get(key));
            return 'int';
          }
        }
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
        // Offset/header constant from a missing Torque-generated base class
        // (`JSObject::kElementsOffset`).
        if (e.object && e.object.kind === 'var' && this.classMap) {
          const q = this.qualifiedExprName(e);
          if (q && q.includes('::')) {
            const owner = q.slice(0, q.lastIndexOf('::'));
            const short = owner.replace(/^.*::/, '');
            const clsName = this.classMap.has(owner) ? owner
              : (this.classMap.has(short) ? short : null);
            if (clsName) {
              const gen = this.generatedConstantFor(clsName, e.name);
              if (gen !== null) {
                a.movImm(0, gen);
                return 'int';
              }
            }
          }
        }
        // Constant from a missing Torque-generated bitfield class
        // (`Map::Bits1::IsConstructorBit::kShift`).
        if (this.classMap) {
          const q = this.qualifiedExprName(e);
          if (q && q.includes('::')) {
            const owner = q.slice(0, q.lastIndexOf('::'));
            const parts = owner.split('::');
            const generated = parts.some((p) => /Bits?$/.test(p) &&
              !this.classMap.has(p));
            if (generated) {
              a.movImm(0, this.syntheticBitfieldConstant(e.name));
              return 'int';
            }
          }
        }
        // A `using` alias of `base::BitField<...>` (`AttributesField::kShift`):
        // the alias is not a registered class, so use a placeholder constant.
        if (this.isBitfieldConstantName(e.name)) {
          const q = this.qualifiedExprName(e);
          if (q && q.includes('::')) {
            const owner = q.slice(0, q.lastIndexOf('::'));
            const short = owner.replace(/^.*::/, '');
            if (!(this.classMap && (this.classMap.has(owner) ||
                this.classMap.has(short)))) {
              a.movImm(0, this.syntheticBitfieldConstant(e.name));
              return 'int';
            }
          }
        }
        // Namespace-qualified constant (`v8::internal::kApiSystemPointerSize`).
        // Namespace bodies are flattened at parse time, so fall back to the
        // unqualified global/enum when the left side is not a real object.
        if (this.isNamespaceQualifier(e.object, fn)) {
          const g = this.globals.get(e.name);
          if (g) { this.loadGlobal(g); return g.type; }
          if (this.enumValues.has(e.name)) {
            a.movImm(0, this.enumValues.get(e.name));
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
          a.emit(stur(0, 29, -8 * (countSlot + 1)));
          a.movImm(1, elemSize);
          a.emit(mul(0, 0, 1));
          a.movImm(1, elemSize);
          a.emit(addReg(0, 0, 1));          // keep one element even for n == 0
          a.bl('__malloc');
          const baseSlot = fn.alloc(`__nab${this.labelSeq++}`, 'ptr');
          a.emit(stur(0, 29, -8 * (baseSlot + 1)));
          if (needsInit) {
            const indexSlot = fn.alloc(`__nai${this.labelSeq++}`, 'int');
            const top = this.label('newarr');
            const end = this.label('newarr');
            a.movImm(0, 0);
            a.emit(stur(0, 29, -8 * (indexSlot + 1)));
            a.label(top);
            a.emit(ldur(0, 29, -8 * (indexSlot + 1)));
            a.emit(ldur(1, 29, -8 * (countSlot + 1)));
            a.emit(cmpReg(0, 1));
            a.bcond(COND.GE, end);
            // x0 = base + index * elementSize
            a.emit(ldur(0, 29, -8 * (baseSlot + 1)));
            a.emit(strPre(0, 31, -16));
            a.emit(ldur(0, 29, -8 * (indexSlot + 1)));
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
            a.emit(ldur(0, 29, -8 * (indexSlot + 1)));
            a.emit(addImm(0, 0, 1));
            a.emit(stur(0, 29, -8 * (indexSlot + 1)));
            a.b(top);
            a.label(end);
          }
          a.emit(ldur(0, 29, -8 * (baseSlot + 1)));
          return 'ptr';
        }
        throw new CompileError('array allocation needs a size or initializer', e);
      }
      case 'new': {
        // Allocate an instance, install the vtable and run the constructor.
        if (debug('DEBUG_NEW')) {
          process.stderr.write('NEW type=' + e.type + ' args=' + ((e.args || []).length) + ' in ' + (fn.owner || '') + '::' + fn.name + '\n');
        }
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
            a.emit(stur(0, 29, -8 * (slot + 1)));
            this.expr(e.args[0], fn);
            a.emit(ldur(1, 29, -8 * (slot + 1)));
            if (size === 1) a.emit(strb(0, 1, 0));
            else a.emit(str(0, 1, 0));
            a.emit(ldur(0, 29, -8 * (slot + 1)));
          }
          return 'ptr';
        }
        throw new CompileError(`cannot allocate unknown type '${e.type || '?'}'`, e);
      }
      case 'methodref':
        throw new CompileError('method references are not supported', e);
      case 'lambda': {
        if (!e.lambdaName) {
          throw new CompileError(
            `lambda was not registered as a function (in ${fn.owner ? fn.owner + '::' : ''}${fn.name})`, e);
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
          // `(unsigned int)` / `(int)` narrows the value explicitly.
          this.truncToType(e.type);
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
   * Load a local stack slot into `rt`. x86 addressing has a full 32-bit
   * displacement, so unlike AArch64 there is no deep-frame split.
   * @param {number} rt @param {number} slot
   */
  ldLocal(rt, slot) {
    this.a.emit(ldur(rt, 29, -8 * (slot + 1)));
  }

  /**
   * Store a word into a local stack slot. x86 addressing has a full 32-bit
   * displacement, so unlike AArch64 there is no deep-frame split.
   * @param {number} rt @param {number} slot
   */
  sturLocal(rt, slot) {
    this.a.emit(stur(rt, 29, -8 * (slot + 1)));
  }

  /**
   * Position of the frame-size immediate emitted by {@link GenBase#emitFunction},
   * ready to be patched once the body has allocated its locals.
   * @returns {number}
   */
  framePatchAt() {
    return this.a.bytes.length;
  }

  /**
   * Rewrite the prologue's placeholder frame adjustment now that the frame
   * size is known.
   * @param {number} at @param {number} frame
   */
  patchFrameSize(at, frame) {
    this.a.patchSubImm(at, 31, frame);
  }

  /**
   * Branch to an address held in `reg`; x86 has no `blr`.
   * @param {number} reg
   */
  emitIndirectCall(reg) {
    this.a.emit(callReg(reg));
  }

  /**
   * x86 addressing can scale an index by 1/2/4/8.
   * @param {number} elemSize @returns {boolean}
   */
  canScaledIndex(elemSize) {
    return elemSize === 1 || elemSize === 2 || elemSize === 4 || elemSize === 8;
  }

  /**
   * `rd = rn + rm * elemSize` via one LEA with a SIB scaled index.
   * @param {number} rd @param {number} rn @param {number} rm
   * @param {number} elemSize @returns {boolean}
   */
  emitScaledIndexAddTo(rd, rn, rm, elemSize) {
    const scale = elemSize === 1 ? 0 : elemSize === 2 ? 1
      : elemSize === 4 ? 2 : elemSize === 8 ? 3 : -1;
    if (scale < 0) return false;
    this.a.emit(leaScaled(rd, rn, rm, scale));
    return true;
  }

  /**
   * x0 = base of the frame slot region — the bijective-state replacement for
   * `movImm(0, size); bl('__malloc')`. The zero-filled contract is preserved
   * by emitting the fill here, per call.
   * @param {number} disp bytes from rbp down to the region base
   */
  emitFrameArrayBase(disp) {
    // lea rax, [rbp - disp] — slot ids grow downward from rbp.
    this.a.emit(addImm(0, 29, -disp));
  }

  /**
   * Zero `plan.bytes` behind the frame-array pointer currently in x0. Uses
   * REP STOSB (ERMSB) so the fill cost is one instruction regardless of size.
   * Same clobber envelope as the mmap allocator: rax/rcx/rdi only.
   * @param {{words: number, bytes: number}} plan
   */
  emitZeroSlotRegion(plan) {
    const a = this.a;
    a.emit(movReg(5, 0));          // rdi = base
    a.movImm(0, 0);                // al = 0
    a.movImm(1, plan.bytes);       // rcx = count
    a.repStosb();                  // REP STOSB: [rdi] = al, n = rcx
  }

  /** Load an element of a frame-resident array via a direct rbp-relative read. */
  emitFrameElemLoad(rt, disp, size) {
    this.emitElemLoad(rt, 29, disp, size);
  }

  /** Store an element of a frame-resident array via a direct rbp-relative write. */
  emitFrameElemStore(rt, disp, size) {
    this.emitElemStore(rt, 29, disp, size);
  }

  /** Diagnostic hook for an unsupported binary operator. */
  reportUnsupportedBinary(e, fn, op) {
    if (!debug('DEBUG_STREAM') || op !== '<<') return;
    const l = e.left || {};
    process.stderr.write(`STREAMFAIL line=${e.line} left=${l.kind}:${l.name || ''} obj=${l.object && l.object.kind}:${l.object && l.object.name} sc=${this.streamClassOf(e.left, fn)}\n`);
  }

  binary(e, fn) {
    const handled = this.binaryPrelude(e, fn);
    if (handled) return handled.type;
    const a = this.a;
    const op = e.op;

    // `(v >> a) | (v << (bits - a))` is a rotate. Lowering it to one `ror`
    // instead of two shifts, a temp push/pop and an OR is the single biggest
    // win in the SHA-2 round loop.
    const rot = this.matchRotate(e, fn);
    if (rot) {
      this.expr(rot.value, fn);
      a.emit(rorImm(0, rot.amount, rot.bits));
      // The 32-bit rotate writes %eax, zero-extending the canonical result; a
      // 64-bit rotate needs no narrowing either, so the trunc is only for an
      // intermediate width (which matchRotate never produces).
      if (rot.bits !== 32 && rot.bits !== 64) this.truncIntResult(e, fn);
      return 'int';
    }

    // Constant shift count: one `shl`/`shr`/`sar` with an immediate instead of
    // materialising the count in x1 and shifting by register.
    const sh = this.matchShiftImm(e, fn);
    if (sh) {
      const logical = this.isUnsignedExpr(e.left, fn) ||
        this.isUnsignedExpr(e.right, fn);
      this.expr(e.left, fn);
      if (op === '<<') a.emit(shlImm(0, sh.amount, sh.bits));
      else if (logical) a.emit(shrImm(0, sh.amount, sh.bits));
      else a.emit(sarImm(0, sh.amount, sh.bits));
      // A 32-bit x86 shift zero-extends its destination, so an unsigned result
      // is already canonical; signed results need the sign extension back.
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
    // A 32-bit result can lower to a 32-bit (w32) register form, which zeroes
    // the upper half of the destination register by itself so an unsigned
    // result is canonical immediately. Measured on Zen 4 (interleaved perf):
    // executing 682M fewer instructions still cost 82M more cycles (IPC fell
    // 3.97 -> 3.61); the removed zero-extending truncs ride in shadow positions
    // of an already-wide µop stream. So w32 stays off on x86 by default; the
    // forms remain available with MSR_W32=1 for re-evaluation on other
    // µarchitectures. The AArch64 backend keeps w32 enabled.
    const unsigned = this.isUnsignedExpr(e.left, fn) ||
      this.isUnsignedExpr(e.right, fn);
    const desc = this.cIntResultType(e, fn);
    const w32 = flag('W32') && !!desc && desc.bits === 32 &&
      (op === '+' || op === '-' || op === '*' || op === '&' ||
        op === '|' || op === '^' || op === '<<' || op === '>>');
    this.arith(op, e, unsigned, w32);
    // C integer arithmetic wraps at the width of the result type; the
    // backend's words are 64-bit, so narrow the result explicitly unless the
    // 32-bit register form (or a provably redundant bitwise trunc) already
    // produced the canonical value.
    if (!(w32 && desc.unsigned) && !this.bitwiseTruncRedundant(e, fn)) {
      this.truncIntResult(e, fn);
    }
    return 'int';
  }

  incdec(e, fn) {
    const a = this.a;
    if (e.operand.kind !== 'var') {
      const t = this.exprType(e.operand, fn);
      // Array element / pointer deref: use the generic address path. Postfix
      // forms used as values must yield the old value, so pass the kind down.
      this.assignThroughAddress(
        {
          op: e.op === '--' ? '--' : '++',
          target: e.operand,
          kind: e.kind === 'postinc' ? 'postinc' : undefined,
          line: e.line,
        },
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
      // Bare field increment inside a method: `n++` means `this->n++`.
      if (fn.owner) {
        const off = this.classFieldOffset(fn.owner, e.operand.name);
        if (off >= 0) {
          const member = {
            kind: 'member',
            object: { kind: 'var', name: 'this' },
            name: e.operand.name,
          };
          e.operand = member;
          const t = this.exprType(member, fn);
          this.assignThroughAddress(
            { op: e.op === '--' ? '--' : '++', target: member, line: e.line },
            fn,
          );
          return t;
        }
      }
      if (this.isCpp() && !this.strict) { a.movImm(0, 0); return 'int'; }
      throw new CompileError(`unknown variable '${e.operand.name}'`, e);
    }
    const base = -8 * (v.slot + 1);
    if (v.isRef) {
      const isFloat = v.refValueType === 'float';
      const rw = isFloat ? 8 : this.elemStorageWidth(v.refValueType || v.type);
      a.emit(ldur(1, 29, base));             // x1 = referent address
      a.emit(strPre(1, 31, -16));
      this.emitElemLoad(0, 1, 0, rw);        // old value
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
      a.emit(ldur(0, 29, base));
      a.emit(fmovFromGpr(0, 0));
      a.movImm(1, f64bits(1));
      a.emit(fmovFromGpr(1, 1));
      if (e.kind === 'postinc') {
        a.emit(fmovToGpr(9, 0));
        if (e.op === '--') a.emit(fsub(0, 0, 1));
        else a.emit(fadd(0, 0, 1));
        a.emit(fmovToGpr(0, 0));
        a.emit(stur(0, 29, base));
        a.emit(movReg(0, 9));
      } else {
        if (e.op === '--') a.emit(fsub(0, 0, 1));
        else a.emit(fadd(0, 0, 1));
        a.emit(fmovToGpr(0, 0));
        a.emit(stur(0, 29, base));
      }
      return 'float';
    }
    a.emit(ldur(0, 29, base));
    const step = this.incrementStep(v);
    if (e.kind === 'postinc') {
      a.emit(movReg(9, 0));
      if (e.op === '--') a.emit(subImm(0, 0, step));
      else a.emit(addImm(0, 0, step));
      a.emit(stur(0, 29, base));
      a.emit(movReg(0, 9));
    } else {
      if (e.op === '--') a.emit(subImm(0, 0, step));
      else a.emit(addImm(0, 0, step));
      a.emit(stur(0, 29, base));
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

    // Functional cast to an enum type: `Type(value)` / `C::Type(value)`.
    // Unlike a class, an enum has no constructor to call.
    const calleeName = this.qualifiedExprName(callee);

    // `std::move` / `std::forward` are identity operations here: class values
    // are represented by pointers, so there is nothing to move.
    if (this.isMoveForwardCall(e)) {
      return this.expr(e.args[0], fn);
    }

    // `assert` normally arrives as a preprocessor macro. When <cassert> was
    // not expanded (or the call survives in a constexpr helper), it has no
    // runtime effect in this compiler; treat it as a no-op rather than
    // requiring an implementation.
    if (this.isCpp() && calleeName === 'assert') {
      return 'int';
    }
    if (calleeName && (e.args || []).length === 1 &&
        this.enumDeclForType(calleeName)) {
      const t = this.exprType(e.args[0], fn);
      this.expr(e.args[0], fn);
      this.coerce(t, 'int');
      return 'int';
    }

    // Functional cast to a primitive type or a `using` alias of one:
    // `int8_t(x)`, `compare_internal::value_type(x)`, `size_t(n)`.
    // A user-defined function or method with the same name wins (Kotlin
    // allows `fun double(x: Int)`).
    if (calleeName && !e.infix && (e.args || []).length === 1 &&
        !this.candidatesFor(null, calleeName).length &&
        !(fn.owner && this.candidatesFor(fn.owner, calleeName).length)) {
      const pd = this.typeDescriptor(calleeName);
      if (pd.kind === 'int' || pd.kind === 'float') {
        const t = this.exprType(e.args[0], fn);
        this.expr(e.args[0], fn);
        this.coerce(t, pd.kind);
        return pd.kind;
      }
    }

    // Functional cast constructing a class value. `DEFINE_OPERATORS_FOR_FLAGS`
    // expands to `Type(lhs)` where `Type` is a `using` alias of `Flags<...>`.
    if (calleeName && !e.infix) {
      // A template specialization in functional-cast position spells its
      // arguments outside the callee name: `Maybe<void>(...)`.
      const castSpelling = e.templateArgs
        ? `${calleeName}${e.templateArgs}` : calleeName;
      const castClass = this.resolveClassType(this.canonicalBase(castSpelling));
      const bareCallee = callee.kind === 'var' ? callee.name : null;
      if (castClass && !(bareCallee && this.candidatesFor(null, bareCallee).length)) {
        this.emitAllocAndCtor(castClass, e.args || [], fn);
        return 'int';
      }
    }

    // `std::numeric_limits<T>::max()` and friends from <limits>.
    if (callee.kind === 'member') {
      const nlChain = memberChain(callee);
      const nl = this.numericLimitsValue(nlChain, nlChain[nlChain.length - 1]);
      if (nl) {
        a.movImm(0, nl.value);
        return nl.type;
      }
    }

    // A few V8 base::bits helpers are declared in headers but defined in a
    // separate translation unit. Lower the common power-of-two round-up inline
    // so header-only uses compile without linking that file.
    const intrinsicName = calleeName
      ? String(calleeName).replace(/^.*::/, '') : null;
    if ((intrinsicName === 'RoundUpToPowerOfTwo64' ||
         intrinsicName === 'RoundUpToPowerOfTwo32' ||
         intrinsicName === 'RoundUpToPowerOfTwo') &&
        (e.args || []).length === 1) {
      this.expr(e.args[0], fn);
      const done = this.label('roundup');
      a.emit(cmpImm(0, 1));
      a.bcond(COND.LE, done);
      a.emit(subImm(0, 0, 1));
      for (const shift of [1, 2, 4, 8, 16, 32]) {
        a.movImm(1, shift);
        a.emit(lsrv(2, 0, 1));
        a.emit(orrReg(0, 0, 2));
      }
      a.emit(addImm(0, 0, 1));
      a.label(done);
      return 'int';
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
      a.emit(stur(0, 29, -8 * (slot + 1)));
      this.emitArgs(e.args || [], [], fn);
      a.emit(ldur(9, 29, -8 * (slot + 1)));
      a.emit(callReg(9));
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
        a.emit(ldur(0, 29, -8 * (fv.slot + 1)));
        a.emit(stur(0, 29, -8 * (slot + 1)));
        this.emitArgs(e.args || [], [], fn);
        a.emit(ldur(9, 29, -8 * (slot + 1)));
        a.emit(callReg(9));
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
      a.emit(stur(0, 29, -8 * (slot + 1)));
      this.emitArgs(e.args || [], [], fn);
      a.emit(ldur(9, 29, -8 * (slot + 1)));
      a.emit(callReg(9));                 // call x9
      this.emitStackCleanup();
      return 'int';
    }

    if (callee.kind === 'member') {
      const chain = memberChain(callee);
      // A qualified template-id such as `base::bit_cast<int32_t>` keeps its
      // arguments in the final chain component; overload lookup uses the base
      // name and `specializeFunction` infers the arguments from the call.
      const last = String(chain[chain.length - 1]).replace(/<.*$/, '');
      // Nested-class construction: `Outer<T>::Nested(args)`. The nested type
      // is a class value, not a static method.
      if (chain.length >= 2 && !this.objectClass(callee.object, fn) &&
          !this.candidatesFor(null, last).length) {
        const nested = this.resolveClassType(chain.join('::')) ||
          this.resolveClassType(chain.slice(-2).join('::')) ||
          this.resolveClassType(last);
        if (nested) {
          this.emitAllocAndCtor(nested, e.args || [], fn);
          return 'int';
        }
      }
      const limitsValue = this.numericLimitsConstant(chain, fn);
      if (limitsValue !== null) {
        a.movImm(0, limitsValue);
        return 'int';
      }
      // Fences are no-ops in this single-threaded execution model, but their
      // arguments must not be emitted as calls.
      if (last === 'atomic_thread_fence' || last === 'atomic_signal_fence' ||
          last === 'yield') {
        a.movImm(0, 0);
        return 'int';
      }
      if (this.emitAtomicIntrinsic(last, e.args, fn)) return 'int';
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
      // Calls through a function-pointer field (`settings->on_url(at, len)`):
      // the field's declared type is a function-pointer typedef, so marshal
      // the arguments normally and call the stored address indirectly.
      if (objectClass && !this.findMethodCandidates(objectClass, last).length) {
        const fp = this.fnPtrFieldType(objectClass, last);
        if (fp) {
          const off = this.classFieldOffset(objectClass, last);
          if (off < 0) {
            throw new CompileError(
              `function-pointer field '${last}' has no layout in '${objectClass}'`, e);
          }
          const slot = fn.alloc(`__fncall${this.labelSeq++}`, 'int');
          this.expr(callee.object, fn);   // x0 = receiver (object address)
          if (off > 0) a.emit(addImm(0, 0, off));
          a.emit(ldr(0, 0, 0));           // x0 = stored function address
          a.emit(stur(0, 29, -8 * (slot + 1)));
          this.emitArgs(e.args || [], [], fn);
          a.emit(ldur(9, 29, -8 * (slot + 1)));
          a.emit(callReg(9));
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
          method = this.selectOverload(free, e.args || [], fn,
            `function '${last}'`, e.templateArgs);
        }
      }
      // Legacy bare-name fallback for methods declared only in another class
      // (header declaration resolved elsewhere) or for statics called without
      // their class. Prefer the receiver's class candidates above. Never fall
      // back to the enclosing class's own method: `member_.reset()` must not
      // bind to `this->reset()` merely because the member's type is unknown,
      // which would turn the call into unbounded recursion.
      if (!method) {
        const methods = this.lookupMethodCandidates(last)
          .filter((m) => !fn.owner || m.owner !== fn.owner)
          .filter((m) => {
            // Only inherited methods are legitimate here: an unrelated class
            // that happens to use the same method name must not be called with
            // this receiver (e.g. `optional.reset()` must never bind to
            // `PretenuringHandler::reset`).
            const recv = objectClass || fn.owner;
            return !!m.owner && (this.isDerivedClass(recv, m.owner) ||
              this.isDerivedClass(m.owner, recv));
          });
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
            a.emit(callReg(10));  // call x10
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
      if (debug('DEBUG_CALL') && (last === 'push_back' || last === 'StringEndsWith')) {
        const cands = this.findMethodCandidates(objectClass || '', last);
        const cinfo = cands.map((c) => `${functionSig(c)}[${(c.params || []).map((p) => (p.rawType ? p.rawType + '|' : '') + p.type).join(',')}]`).join(' ; ');
        const ainfo = (e.args || []).map((x) => JSON.stringify(this.exprDescriptor(x, fn))).join(' ; ');
        process.stderr.write(`CALLFAIL ${last} fn=${fn.owner || ''}::${fn.name} line=${e.line} objectClass=${objectClass} methods=${cands.length} declared=${declared && declared.owner} body=${declared && !!declared.body} cands=${cinfo} args=${ainfo}\n`);
        if (!objectClass && env('DEBUG_CALL') === '2') {
          process.stderr.write(`  RECV ${JSON.stringify(callee.object).slice(0, 500)}\n`);
        }
      }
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
          this.candidatesFor(null, last), e.args || [], fn,
          `function '${last}'`, e.templateArgs);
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
          a.emit(stur(0, 29, -8 * (s0 + 1)));
          this.expr(e.args[1], fn);
          a.emit(stur(0, 29, -8 * (s1 + 1)));
          a.emit(ldur(0, 29, -8 * (s0 + 1)));
          a.emit(ldur(1, 29, -8 * (s1 + 1)));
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
        // Torque-generated bitfield helpers (`HashBits::encode`,
        // `HashFieldTypeBits::decode`, ...) live in headers this source
        // checkout does not contain. Model them as identity operations so the
        // surrounding code still compiles; the values are placeholders.
        const generatedClass = chain.length >= 2 ? chain[chain.length - 2] : null;
        if (generatedClass && /Bits?$/i.test(generatedClass) &&
            (!this.classMap || !this.classMap.has(generatedClass))) {
          if (e.args && e.args.length) this.expr(e.args[0], fn);
          else a.movImm(0, 0);
          this.emitStackCleanup();
          return 'int';
        }
        if (this.strict) {
          if (debug('DEBUG_CONST')) {
            const cands = this.candidatesFor(null, last).map((c) => `${c.name}/${(c.params || []).length}${c.templateParams ? '<tpl>' : ''}${c.body ? '' : '(decl)'} owner=${c.owner}`);
            process.stderr.write(`UNDEF chain=${chain.join('::')} last=${last} fn=${fn.owner ? fn.owner + '::' : ''}${fn.name} line=${e.line} cands=[${cands.join(', ')}]\n`);
          }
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

    // Calling a function object: `h(x)` where `h` is an instance of a class
    // defining `operator()`.
    const callableClass = this.objectClass(callee, fn);
    if (callableClass) {
      const cb = this.findMethodCandidates(callableClass, 'operator()');
      if (cb.length) {
        const method = this.selectOverload(cb, e.args || [], fn,
          `operator() '${callableClass}'`, e.templateArgs);
        if (method) {
          const total = this.emitArgs(e.args, method.params, fn, callee);
          a.bl(method.symbol || symbolName(method.owner || callableClass, method.name));
          this.emitStackCleanup();
          return this.retOf(method);
        }
      }
    }

    // Unqualified atomic builtins (`using namespace std;` or helper wrappers).
    if (this.emitAtomicIntrinsic(name, e.args, fn)) return 'int';

    // Fatal/abort helpers terminate the process. Their definitions live in
    // other translation units; lower them to an exit syscall so control never
    // falls through into whatever follows the check.
    if (['V8_Fatal', 'abort', 'FatalProcessOutOfMemory', '__assert_fail',
      'base::V8_Fatal', 'v8::base::V8_Fatal'].includes(name) &&
        !this.candidatesFor(null, name).length) {
      a.movImm(0, 1);
      a.bl('__exit');
      a.movImm(0, 0);
      return 'int';
    }

    // Freestanding libc subset implemented by the runtime.
    if (this.program && this.program.lang === 'cpp') {
      // A null prototype keeps inherited names (`constructor`, `toString`, ...)
      // from being mistaken for implemented libc functions.
      const libc = runtimeLibc(name);
      if (libc && !this.candidatesFor(null, name).length &&
          !(fn.owner && this.candidatesFor(fn.owner, name).length)) {
        const nreg = this.emitArgs(e.args, libc.params, fn);
        a.bl(libc.label);
        this.emitStackCleanup();
        return libc.ret;
      }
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
            a.emit(callReg(10));                 // call x10
          } else {
            a.bl(method.symbol || symbolName(ownerClass, method.name));
          }
          this.emitStackCleanup();
          return this.retOf(method);
        }
      }
    }

    let target = this.selectOverload(
      this.candidatesFor(null, name), e.args || [], fn,
      `function '${name}'`, e.templateArgs);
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
      if (debug('DEBUG_CALL')) {
        process.stderr.write(`UNKNOWN CALL name=${name} fn=${fn.name} owner=${fn.owner} line=${e.line} callee=${JSON.stringify(callee)}\n`);
        const free = this.candidatesFor(null, name);
        process.stderr.write(`  free candidates: ${free.length} ` +
          `${free.map((c) => `${c.name}/${functionSig(c)}${c.body ? '' : '(decl)'}`).join(',')}\n`);
        if (fn.owner) {
          process.stderr.write(`  owner methods: ${this.findMethodCandidates(fn.owner, name).map((m) => m.name + '@' + m.owner).join(',')}\n`);
          const cls = this.classMap.get(fn.owner);
          process.stderr.write(`  owner bases: ${JSON.stringify(cls && cls.bases)}\n`);
        }
      }
      throw new CompileError(`call to unknown function '${name}'`, e);
    }
    const nreg = this.emitArgs(e.args, target.params, fn);
    const targetName = target.symbol || symbolName(target.owner, target.name);
    a.bl(targetName);
    this.emitStackCleanup();
    return this.retOf(target);
  }
}

export const generate = createGenerate(Gen);
