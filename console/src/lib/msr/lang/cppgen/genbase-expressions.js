/**
 * Expression emission helpers shared by both code generators: arithmetic, element loads and stores, calls and streams.
 *
 * Mixin for {@link GenBase}; the bodies are the same code that lived in the
 * single class before the split. The importing shell fixes the attach order.
 */

import { debug } from '../../debug.js';
import {
  align,
  CompileError,
  Fn,
  mangle,
  normalizeRet,
  POINTER_CMP_OPS,
  f64bits,
  isRefType,
  stripRefType,
  typeOfName,
} from './shared.js';

export const GenBaseExpressions = {
  /**
   * Shared front half of binary lowering. Logical operators, stream insertion,
   * overloads, string/float/pointer rules and constant folding are target
   * independent; the caller owns rotate, shift and arithmetic selection.
   *
   * @returns {{type: any}|null} the result type when handled, or `null` when
   * the caller must lower the remaining integer operation
   */
  binaryPrelude(e, fn) {
    const a = this.a;
    const enc = this.enc;
    const op = e.op;
    if (op === '&&' || op === '||') return { type: this.logical(e, fn) };

    if (op === '<<' && this.streamClassOf(e.left, fn)) {
      return { type: this.emitStreamInsert(e, fn) };
    }

    const overload = this.resolveOperatorOverload(op, e.left, e.right, fn);
    if (overload) return { type: this.emitOperatorOverload(overload, e, fn) };

    const lt = this.exprType(e.left, fn);
    const rt = this.exprType(e.right, fn);

    if (op === '+' && (lt === 'string' || rt === 'string')) {
      const cLike = !this.program || this.program.lang === 'cpp';
      if (cLike && (lt === 'string') !== (rt === 'string')) {
        this.expr(e.left, fn);
        a.emit(enc.strPre(0, 31, -16));
        this.expr(e.right, fn);
        a.emit(enc.movReg(1, 0));
        a.emit(enc.ldrPost(0, 31, 16));
        a.emit(enc.addReg(0, 0, 1));
        return { type: 'string' };
      }
      return { type: this.concat(e, fn) };
    }
    if (lt === 'string' || rt === 'string') {
      const nullCmp = (op === '==' || op === '!=') &&
        this.isNullPointerExpr(lt === 'string' ? e.right : e.left);
      if ((op === '==' || op === '!=') && !nullCmp) {
        return { type: this.strcmp(e, fn) };
      }
      if (op === '-' || POINTER_CMP_OPS.has(op)) {
        this.expr(e.left, fn);
        a.emit(enc.strPre(0, 31, -16));
        this.expr(e.right, fn);
        a.emit(enc.movReg(1, 0));
        a.emit(enc.ldrPost(0, 31, 16));
        if (op === '-') {
          a.emit(enc.subReg(0, 0, 1));
          return { type: (lt === 'string' && rt === 'string') ? 'int' : 'string' };
        }
        this.arith(op, e);
        return { type: 'int' };
      }
      this.reportUnsupportedBinary(e, fn, op);
      throw new CompileError(`operator '${op}' on a string is not supported`, e);
    }
    if (lt === 'float' || rt === 'float') {
      return { type: this.floatBinary(e, fn, lt, rt) };
    }
    if ((lt === 'ptr' || rt === 'ptr') && (op === '+' || op === '-')) {
      return { type: this.pointerArith(e, fn, lt, rt) };
    }
    if (lt === 'ptr' || rt === 'ptr') {
      if (!POINTER_CMP_OPS.has(op)) {
        throw new CompileError(`operator '${op}' on a pointer is not supported`, e);
      }
    }

    const folded = this.foldIntConst(e);
    if (folded !== null) {
      a.movImm(0, folded);
      return { type: 'int' };
    }
    return null;
  },

  /** Optional diagnostic hook before an unsupported binary operator throws. */
  reportUnsupportedBinary() {},

  /**
   * Call a closure object with its environment as the first argument. The
   * closure value is a pointer whose first word is the entry address; the
   * indirect branch goes through {@link emitIndirectCall} and environment
   * storage through `ldLocal`/`sturLocal`, so both targets share the body.
   * @param {any} e @param {Fn} fn @param {any} envExpr
   * @param {any[]} params @param {string} rawRet
   */
  emitClosureCall(e, fn, envExpr, params, rawRet) {
    const envName = `__envarg${this.labelSeq++}`;
    const envSlot = fn.alloc(envName, 'ptr');
    this.expr(envExpr, fn);
    this.sturLocal(0, envSlot);
    const args = [{ kind: 'var', name: envName }, ...(e.args || [])];
    const ps = [{ name: '__env', type: 'void*' }, ...(params || [])];
    this.emitArgs(args, ps, fn);
    this.ldLocal(9, envSlot);
    // The closure pointer's first word is the entry address.
    this.a.emit(this.enc.ldr(9, 9, 0));
    this.emitIndirectCall(9);
    this.emitStackCleanup();
    const rt = normalizeRet(rawRet);
    return rt === 'void' ? 'int' : rt;
  },

  /**
   * Address of the implicit `this` object with a constant field offset added.
   * @param {number} off @param {Fn} fn
   */
  fieldAddrViaThis(off, fn) {
    const v = fn.lookup('this');
    if (!v) throw new CompileError('method has no implicit this', null);
    this.ldLocal(0, v.slot);
    if (off > 0) this.a.emit(this.enc.addImm(0, 0, off));
  },

  /**
   * Compute the address of an object expression. Class-typed array elements
   * live inline, so their address is used; other objects evaluate to their
   * heap pointer.
   * @param {any} e @param {Fn} fn
   */
  objectAddress(e, fn) {
    if (!e) throw new CompileError('member access on nothing', e);
    if (e.kind === 'index' && this.objectClass(e, fn)) {
      // Inline class elements live in the array, so their address is needed.
      // Pointer elements (`P* arr[N]`) already evaluate to the pointee address.
      if (this.exprType(e, fn) === 'ptr') this.expr(e, fn);
      else this.addrOf(e, fn);
      return;
    }
    if (e.kind === 'unary' && e.op === '*') {
      // `*smart_ptr` yields the referent address through operator*; a plain
      // pointer dereference evaluates the pointer itself.
      if (this.classDeref(e.operand, fn) !== null) return;
      this.expr(e.operand, fn);
      return;
    }
    // A struct-valued member is stored out of line; C code may write through
    // it (`s->l_desc.dyn_tree = ...`) after allocating the parent with a raw
    // allocator, so materialise the child object on first use.
    if (e.kind === 'member' &&
        typeof this.ensureMemberObjectAddress === 'function') {
      this.ensureMemberObjectAddress(e, fn);
      return;
    }
    this.expr(e, fn);
  },

  /**
   * True when `e` is a null pointer constant (`0`, `NULL`, `nullptr`, or a
   * cast of one). Comparing a pointer against it is a word comparison, not a
   * string-content comparison.
   * @param {any} e @returns {boolean}
   */
  isNullPointerExpr(e) {
    if (!e) return false;
    if (e.kind === 'num') return !e.float && Number(e.value) === 0;
    if (e.kind === 'var') return e.name === 'NULL' || e.name === 'nullptr';
    if (e.kind === 'cast') return this.isNullPointerExpr(e.operand);
    return false;
  },

  /**
   * True when `e` is (part of) a namespace qualifier rather than a value:
   * `internal`, `v8::internal`, etc. Namespace bodies are flattened by the
   * parser, so a qualified constant looks like `internal::CONST`.
   * @param {any} e @param {Fn} fn
   */
  isNamespaceQualifier(e, fn) {
    if (!e) return false;
    if (e.kind === 'var') {
      if (fn.lookup(e.name)) return false;
      if (this.globals.has(e.name)) return false;
      if (this.classMap && this.classMap.has(e.name)) return false;
      return true;
    }
    if (e.kind === 'member') return this.isNamespaceQualifier(e.object, fn);
    return false;
  },

  /**
   * True when an expression names a packed char array, which prints and
   * decays like a string pointer.
   * @param {any} e @param {Fn} fn
   */
  isCharArrayExpr(e, fn) {
    if (!e) return false;
    if (e.kind === 'var') {
      const v = fn.lookup(e.name);
      if (v && v.isArray && v.elemType === 'char') return true;
      const g = this.globals.get(e.name);
      if (g && g.isArray && g.elemType === 'char') return true;
      if (fn.owner) {
        const info = this.classFieldInfo(fn.owner, e.name);
        if (info && info.isArray && this.isCharElemDecl(info.type)) return true;
      }
      return false;
    }
    if (e.kind === 'member') {
      const cls = this.objectClass(e.object, fn);
      const info = cls ? this.classFieldInfo(cls, e.name) : null;
      return !!(info && info.isArray && this.isCharElemDecl(info.type));
    }
    return false;
  },

  /**
   * Narrow the integer in x0 to `bits` (sign- or zero-extending). No-op for
   * 64-bit and wider.
   * @param {number} bits @param {boolean} unsigned
   */
  emitIntTrunc(bits, unsigned) {
    const shift = 64 - bits;
    if (shift <= 0) return;
    const a = this.a;
    const enc = this.enc;
    // A single movsx/movzx (x86) or sxth/uxtw (AArch64) is enough for the C
    // widths; only unusual widths fall back to the shift pair.
    if (typeof enc.truncReg === 'function') {
      const w = enc.truncReg(0, bits, unsigned);
      if (w !== null && w !== undefined) {
        a.emit(w);
        return;
      }
    }
    // x86 shifts take their count from cl (register 1); AArch64 takes it from
    // the named register, so both backends agree on register 1.
    a.movImm(1, shift);
    a.emit(enc.lslv(0, 0, 1));
    a.emit(unsigned ? enc.lsrv(0, 0, 1) : enc.asrv(0, 0, 1));
  },

  /**
   * Narrow the value in x0 to the integer type of `node` when that type is
   * narrower than the 64-bit backing word (C `int`, `unsigned int`, ...).
   * @param {any} node @param {Fn} fn
   */
  truncIntResult(node, fn) {
    if (!this.isCpp()) return;
    const desc = this.cIntResultType(node, fn);
    if (!desc) return;
    this.emitIntTrunc(desc.bits, desc.unsigned);
  },

  /**
   * Narrow the value in x0 to the declared C integer type `type`.
   * @param {string} type
   */
  truncToType(type) {
    if (!this.isCpp()) return;
    const desc = this.cIntDesc(type);
    if (debug('DEBUG_INT')) {
      process.stderr.write(`TRUNC type=${JSON.stringify(type)} bits=${desc && desc.bits} uns=${desc && desc.unsigned}\n`);
    }
    if (!desc) return;
    this.emitIntTrunc(desc.bits, desc.unsigned);
  },

  retOf(f) {
    const key = (f && f.symbol) || mangle(f && f.name);
    const rt = this.retTypes.get(key) || this.retTypes.get(mangle(f && f.name)) || 'int';
    return rt === 'string' ? 'string' : rt === 'float' ? 'float' : rt === 'void' ? 'int' : 'int';
  },

  logical(e, fn) {
    const a = this.a;
    const end = this.label('logend');
    const yes = this.label('logtrue');
    const no = this.label('logfalse');
    // Short-circuit target when an operand decides the result; the other
    // label is the fall-through after the final operand.
    const jump = e.op === '&&' ? no : yes;
    const fall = e.op === '&&' ? yes : no;
    this.expr(e.left, fn);
    if (e.op === '&&') a.cbz(0, jump);
    else a.cbnz(0, jump);
    this.expr(e.right, fn);
    if (e.op === '&&') a.cbz(0, jump);
    else a.cbnz(0, jump);
    a.label(fall);
    a.movImm(0, e.op === '&&' ? 1 : 0);
    a.b(end);
    a.label(jump);
    a.movImm(0, e.op === '&&' ? 0 : 1);
    a.label(end);
    return 'int';
  },

  /**
   * print/println lowering.
   * @param {any} e @param {Fn} fn @param {boolean} newline
   */
  puts(e, fn) {
    const a = this.a;
    const arg = (e.args || [])[0];
    if (arg) {
      this.expr(arg, fn);
      a.bl('__print_str');
    }
    this.emitLiteral('\n');
    a.movImm(0, 0);
    return 'int';
  },

  /** Built-in `putchar`: print one character. */

  putchar(e, fn) {
    const a = this.a;
    const arg = (e.args || [])[0];
    if (arg) {
      const t = this.expr(arg, fn);
      if (t === 'float') this.coerce(t, 'int');
      a.bl('__print_char');
    }
    a.movImm(0, 0);
    return 'int';
  },

  /**
   * Store the vtable pointer for `className` into [x0 + 0]. No-op for classes
   * without virtual methods. Clobbers x1.
   * @param {string} className
   */
  emitVtableInit(className) {
    if (!this.classHasVtable(className)) return;
    const vtableOffset = this.vtableOffsets.get(className);
    if (vtableOffset === undefined) return;
    const a = this.a;
    a.emit(this.enc.strPre(0, 31, -16));                 // save object pointer
    a.addr(1, this.dataVaddr + vtableOffset);            // x1 = vtable address
    a.emit(this.enc.ldrPost(0, 31, 16));                 // restore object pointer
    a.emit(this.enc.str(1, 0, 0));                       // [obj+0] = vtable
  },

  emitCopyWords(className, src, dst) {
    const a = this.a;
    const words = Math.ceil(this.instanceSize(className) / 8);
    for (let i = 0; i < words; i++) {
      a.emit(this.enc.ldr(2, src, i * 8));
      a.emit(this.enc.str(2, dst, i * 8));
    }
  },

  /**
   * Closure metadata for a call callee, if it denotes a capturing lambda.
   * @param {any} callee @param {Fn} fn
   * @returns {{params:any[], ret:string|null}|null}
   */
  closureInfo(callee, fn) {
    if (!callee) return null;
    if (callee.kind === 'lambda') {
      if (!callee.captures || !callee.captures.length) return null;
      return { params: callee.params || [], ret: callee.retType || null };
    }
    if (callee.kind === 'var') {
      const v = fn.lookup(callee.name);
      if (v && v.isClosure) {
        return { params: v.closureParams || [], ret: v.closureRet || null };
      }
    }
    return null;
  },

  /**
   * Read a field from `this` (current method) at a known byte offset.
   * @param {Fn} fn @param {string} name @param {number} off @param {string} cls
   * @returns {string}
   */
  fieldRead(fn, name, off, cls) {
    this.fieldAddrViaThis(off, fn);
    this.a.emit(this.enc.ldr(0, 0, 0));
    return this.classFieldType(cls, name);
  },

  /**
   * Read a field from `object` at a known byte offset. Result in x0.
   * @param {any} object @param {number} off @param {Fn} fn
   * @param {string} [type]
   */
  fieldReadVia(object, off, fn, type = 'int') {
    this.objectAddress(object, fn);
    if (off > 0) this.a.emit(this.enc.addImm(0, 0, off));
    this.a.emit(this.enc.ldr(0, 0, 0));
    return type;
  },

  /** Compute the address of a field at `off` from `object`. Result in x0. */

  fieldAddrVia(object, off, fn) {
    this.objectAddress(object, fn);
    if (off > 0) this.a.emit(this.enc.addImm(0, 0, off));
  },

  /** Load a scalar element `size` bytes wide into `rt` from `[rn + off]`. */

  emitElemLoad(rt, rn, off, size) {
    if (size === 1) this.a.emit(this.enc.ldrb(rt, rn, off));
    else if (size === 2) this.a.emit(this.enc.ldrh(rt, rn, off));
    else if (size === 4) this.a.emit(this.enc.ldr32(rt, rn, off));
    else this.a.emit(this.enc.ldr(rt, rn, off));
  },

  /** Store `rt` as a scalar element `size` bytes wide to `[rn + off]`. */

  emitElemStore(rt, rn, off, size) {
    if (size === 1) this.a.emit(this.enc.strb(rt, rn, off));
    else if (size === 2) this.a.emit(this.enc.strh(rt, rn, off));
    else if (size === 4) this.a.emit(this.enc.str32(rt, rn, off));
    else this.a.emit(this.enc.str(rt, rn, off));
  },

  /**
   * Storage width of an lvalue reached through a pointer or array subscript.
   * Returns null for plain variables and struct members (word model).
   * @param {any} target @param {Fn} fn @returns {number|null}
   */
  lvalueElemSize(target, fn) {
    if (!target) return null;
    if (target.kind === 'index') {
      // A class-defined `operator[]` yields an lvalue of the referent type
      // (`Vec<int>`'s `T&`): store at the referent's C width, never at the
      // receiver class's instance size.
      const cls = this.objectClass(target.object, fn);
      if (cls && this.isClassValueExpr(target.object, fn) &&
          this.findMethodCandidates(cls, 'operator[]').length) {
        const refInner = this.refReturnInner({
          kind: 'call',
          callee: { kind: 'member', object: target.object, name: 'operator[]' },
          args: [target.index], line: target.line,
        }, fn);
        return refInner ? this.elemStorageWidth(refInner)
          : this.elementSizeOf(target.object, fn);
      }
      return this.elementSizeOf(target.object, fn);
    }
    if (target.kind === 'unary' && target.op === '*') {
      return this.elementSizeOf(target.operand, fn);
    }
    return null;
  },

  /**
   * Floating point binary operation. Values are IEEE-754 doubles carried as
   * raw 64-bit words in x0; operands are converted according to their static
   * types before the operation.
   * @param {any} e @param {Fn} fn @param {string} lt @param {string} rt
   * @returns {'int'|'float'}
   */
  floatBinary(e, fn, lt, rt) {
    const a = this.a;
    const op = e.op;
    this.expr(e.left, fn);
    this.coerce(lt, 'float');
    a.emit(this.enc.strPre(0, 31, -16));
    this.expr(e.right, fn);
    this.coerce(rt, 'float');
    a.emit(this.enc.movReg(1, 0));
    a.emit(this.enc.ldrPost(0, 31, 16));
    a.emit(this.enc.fmovFromGpr(0, 0));
    a.emit(this.enc.fmovFromGpr(1, 1));

    switch (op) {
      case '+': a.emit(this.enc.fadd(0, 0, 1)); break;
      case '-': a.emit(this.enc.fsub(0, 0, 1)); break;
      case '*': a.emit(this.enc.fmul(0, 0, 1)); break;
      case '/': a.emit(this.enc.fdiv(0, 0, 1)); break;
      default: {
        /** @type {Record<string, number>} */
        const map = {
          '==': this.enc.COND.EQ, '!=': this.enc.COND.NE, '<': this.enc.COND.MI, '<=': this.enc.COND.LS,
          '>': this.enc.COND.GT, '>=': this.enc.COND.GE, '===': this.enc.COND.EQ, '!==': this.enc.COND.NE,
        };
        const cond = map[op];
        if (cond === undefined) throw new CompileError(`operator '${op}' on floating point is not supported`, e);
        a.emit(this.enc.fcmp(0, 1));
        const yes = this.label('fcmp');
        a.movImm(0, 1);
        a.bcond(cond, yes);
        a.movImm(0, 0);
        a.label(yes);
        return 'int';
      }
    }
    a.emit(this.enc.fmovToGpr(0, 0));
    return 'float';
  },

  /**
   * Pointer arithmetic. Allocations use word-sized elements, so every element
   * is 8 bytes. `p + n` / `p - n` scale n by 8; `p - q` yields an element count.
   * @param {any} e @param {Fn} fn
   * @param {string} lt @param {string} rt
   */
  pointerArith(e, fn, lt, rt) {
    const a = this.a;
    const op = e.op;
    const elemSize = lt === 'ptr' ? this.elementSizeOf(e.left, fn) : this.elementSizeOf(e.right, fn);
    if (lt === 'ptr' && rt === 'ptr') {
      if (op !== '-') throw new CompileError(`operator '${op}' on two pointers is not supported`, e);
      this.expr(e.left, fn);
      a.emit(this.enc.strPre(0, 31, -16));
      this.expr(e.right, fn);
      a.emit(this.enc.movReg(1, 0));
      a.emit(this.enc.ldrPost(0, 31, 16));
      a.emit(this.enc.subReg(0, 0, 1));
      a.movImm(1, elemSize);
      a.emit(this.enc.sdiv(0, 0, 1));
      return 'int';
    }
    if (rt === 'ptr' && op === '-') {
      throw new CompileError('cannot subtract a pointer from an integer', e);
    }

    this.expr(e.left, fn);
    a.emit(this.enc.strPre(0, 31, -16));
    this.expr(e.right, fn);
    a.emit(this.enc.movReg(1, 0));
    a.emit(this.enc.ldrPost(0, 31, 16));
    if (lt === 'ptr') {
      // Scale the integer offset (right operand).
      a.movImm(2, elemSize);
      a.emit(this.enc.mul(1, 1, 2));
    } else {
      // int + ptr: left operand is the offset, right is the address.
      a.movImm(2, elemSize);
      a.emit(this.enc.mul(0, 0, 2));
    }
    if (op === '+') a.emit(this.enc.addReg(0, 0, 1));
    else a.emit(this.enc.subReg(0, 0, 1));
    return 'ptr';
  },

  /**
   * Emit a side-effect-free right-hand operand directly into an arbitrary
   * register, leaving x0 (the left operand) untouched. Binary lowering uses
   * this to skip the push/pop round-trip for literals, string addresses, scalar
   * variable reads and small subscript reads.
   *
   * Only leaves are accepted: anything that can emit a call or branch must keep
   * the generic stack lowering. The subscript path may use x2 as scratch, but
   * never x0.
   * @param {number} reg @param {any} e @param {Fn} fn @returns {boolean}
   */
  emitSimpleInto(reg, e, fn) {
    if (!e) return false;
    switch (e.kind) {
      case 'num':
        this.a.movImm(reg, e.float ? f64bits(e.value)
          : (e.big !== undefined ? e.big : e.value));
        return true;
      case 'str': {
        const off = this.str(e.value);
        this.a.addr(reg, this.dataVaddr + off);
        return true;
      }
      case 'var': {
        const v = fn.lookup(e.name);
        if (v) {
          this.ldLocal(reg, v.slot);
          if (v.isRef && !v.class) {
            this.emitElemLoad(reg, reg, 0,
              this.elemStorageWidth(v.refValueType || v.type));
          }
          return true;
        }
        const g = this.globals.get(e.name);
        if (g) {
          this.a.addr(reg, this.dataVaddr + g.off);
          this.a.emit(this.enc.ldr(reg, reg, 0));
          return true;
        }
        return false;
      }
      case 'index':
        return this.emitSimpleIndexInto(reg, e, fn);
      default:
        return false;
    }
  },

  /**
   * Load a subscript expression into `reg` without touching x0.
   *
   * This is the leaf-index fast path for binary right operands: `W[i]` and
   * `W[i - 7]` can be materialised directly instead of spilling the left
   * operand to the stack. The base must be a plain variable and the index a
   * variable (optionally offset by a literal), so no calls or nested
   * subscripts run while x0 is live.
   * @param {number} reg @param {any} e @param {Fn} fn @returns {boolean}
   */
  emitSimpleIndexInto(reg, e, fn) {
    if (!e || e.kind !== 'index' || reg === 2) return false;
    const obj = e.object;
    if (!obj || obj.kind !== 'var') return false;
    // A class with a user-defined `operator[]` must run that call through the
    // generic path. `classSubscript` is not a pure probe (it emits the call),
    // so test the class/method tables directly here.
    const cls = this.objectClass(obj, fn);
    if (cls && this.isClassValueExpr(obj, fn) &&
        this.findMethodCandidates(cls, 'operator[]').length) {
      return false;
    }
    const elemSize = this.elementSizeOf(obj, fn);
    if (!(elemSize >= 1)) return false;
    const k = this.foldIntConst(e.index);
    if (k !== null) {
      const disp = k * elemSize;
      if (!this.dispFits(disp)) return false;
      if (!this.emitSimpleInto(reg, obj, fn)) return false;
      if (disp > 0) this.a.emit(this.enc.addImm(reg, reg, disp));
      else if (disp < 0) this.a.emit(this.enc.subImm(reg, reg, -disp));
      this.emitElemLoad(reg, reg, 0, elemSize);
      return true;
    }
    let idx = e.index;
    let off = 0;
    if (idx && idx.kind === 'binary' && (idx.op === '+' || idx.op === '-') &&
        idx.left && idx.left.kind === 'var') {
      const c = this.foldIntConst(idx.right);
      if (c !== null) { off = idx.op === '+' ? c : -c; idx = idx.left; }
    }
    if (!idx || idx.kind !== 'var') return false;
    const disp = off * elemSize;
    if (!this.dispFits(disp) || !this.canScaledIndex(elemSize)) return false;
    if (!this.emitSimpleInto(reg, obj, fn)) return false;
    if (!this.emitSimpleInto(2, idx, fn)) return false;
    if (!this.emitScaledIndexAddTo(reg, reg, 2, elemSize)) return false;
    if (disp > 0) this.a.emit(this.enc.addImm(reg, reg, disp));
    else if (disp < 0) this.a.emit(this.enc.subImm(reg, reg, -disp));
    this.emitElemLoad(reg, reg, 0, elemSize);
    return true;
  },

  /**
   * Byte displacement from the frame pointer of a local array element whose
   * index is a compile-time constant, when that array lives in a frame slot.
   * Backends can then load or store the element directly (`[rbp+disp]` /
   * `[x29+disp]`) instead of reloading the array's base pointer and adding the
   * index. Returns null for dynamic indices, out-of-range elements, globals,
   * heap arrays and multi-dimensional arrays.
   * @param {any} e index node @param {Fn} fn @param {number} elemSize
   * @returns {number|null}
   */
  frameArrayElemDisp(e, fn, elemSize) {
    if (!e || e.kind !== 'index' || !e.object || e.object.kind !== 'var') return null;
    const v = fn.lookup(e.object.name);
    if (!v || !v.isArray || v.frameDisp == null || v.rowSize) return null;
    const idx = this.foldIntConst(e.index);
    if (idx === null || !Number.isInteger(idx) || idx < 0) return null;
    if (v.arrayLen != null && idx >= v.arrayLen) return null;
    return -v.frameDisp + idx * elemSize;
  },

  /**
   * Leave the address of a subscript expression `e` in x0.
   *
   * A constant index folds into the displacement, so unrolled code such as
   * SHA-256's `S[(64 - i) % 8]` becomes one base load plus one address add
   * instead of a runtime multiply/add (and, with folding enabled, a division).
   * A simple variable index is materialised directly into x1 without the stack
   * round-trip. Everything else keeps the shared stack-based lowering.
   * @param {any} e @param {Fn} fn @param {number} elemSize
   */
  emitIndexAddress(e, fn, elemSize) {
    const a = this.a;
    // A nested subscript (`a[i][j]`) normally needs the address of row `i`,
    // not the value stored there. When the inner container holds pointers
    // (`char *b[N]`, `T** p`), the element is an address stored in memory, so
    // `b[i][j]` must load it; taking the slot's address would index the
    // pointer array itself and silently read the stack (or a stray arena
    // word) for large offsets.
    if (e.object && e.object.kind === 'index') {
      if (this.indexResultIsPointer(e.object, fn)) this.expr(e.object, fn);
      else this.addrOf(e.object, fn);
    } else {
      this.expr(e.object, fn);
    }
    const idx = this.foldIntConst(e.index);
    if (idx !== null) {
      const disp = idx * elemSize;
      if (this.dispFits(disp)) {
        if (disp > 0) a.emit(this.enc.addImm(0, 0, disp));
        else if (disp < 0) a.emit(this.enc.subImm(0, 0, -disp));
        return;
      }
    }
    if (this.emitSimpleInto(1, e.index, fn)) {
      if (this.emitScaledIndexAddTo(0, 0, 1, elemSize)) return;
      a.movImm(2, elemSize);
      // Multiply into x1: x86's `mul` begins with `mov rd, rn`, so using x2 as
      // both destination and source would destroy the element size.
      a.emit(this.enc.mul(1, 1, 2));
      a.emit(this.enc.addReg(0, 0, 1));
      return;
    }
    a.emit(this.enc.strPre(0, 31, -16));
    this.expr(e.index, fn);
    a.emit(this.enc.ldrPost(1, 31, 16));         // x1 = base
    a.movImm(2, elemSize);
    a.emit(this.enc.mul(0, 0, 2));
    a.emit(this.enc.addReg(0, 0, 1));
  },

  /**
   * Whether `index * elemSize` can be folded into an addressing mode.
   * @param {number} elemSize @returns {boolean}
   */
  canScaledIndex(elemSize) {
    return false;
  },

  /**
   * Emit `rd = rn + rm * elemSize` with a scaled addressing mode. Backends
   * that can encode it replace a mov/mul/add triplet with one instruction.
   * @param {number} rd @param {number} rn @param {number} rm
   * @param {number} elemSize @returns {boolean}
   */
  emitScaledIndexAddTo(rd, rn, rm, elemSize) {
    return false;
  },

  /**
   * Whether a byte displacement can be encoded by this backend's address-add
   * immediate. x86-64 uses a 32-bit displacement; AArch64 ADD/SUB carry a
   * 12-bit unsigned immediate, so larger constant indices fall back to the
   * runtime multiply path (still correct, just not folded).
   * @param {number} disp @returns {boolean}
   */
  dispFits(disp) {
    return disp >= -0x80000000 && disp <= 0x7fffffff;
  },

  /** @param {string} op @param {any} node */

  arith(op, node, unsigned = false, w32 = false) {
    const a = this.a;
    /** Pick the 32-bit (zero-extending) register form when the backend
     *  provides one; both 32-bit forms self-canonicalize the result width. */
    const form = (name64, name32) => (w32 && this.enc[name32]) ? this.enc[name32] : this.enc[name64];
    switch (op) {
      case '+': a.emit(form('addReg', 'addReg32')(0, 0, 1)); return;
      case '-': a.emit(form('subReg', 'subReg32')(0, 0, 1)); return;
      case '*': a.emit(form('mul', 'mul32')(0, 0, 1)); return;
      case '/': a.emit(unsigned ? this.enc.udiv(0, 0, 1) : this.enc.sdiv(0, 0, 1)); return;
      case '%':
        a.emit(unsigned ? this.enc.udiv(2, 0, 1) : this.enc.sdiv(2, 0, 1));
        a.emit(this.enc.msub(0, 2, 1, 0));
        return;
      case '&': a.emit(form('andReg', 'andReg32')(0, 0, 1)); return;
      case '|': a.emit(form('orrReg', 'orrReg32')(0, 0, 1)); return;
      case '^': a.emit(form('eorReg', 'eorReg32')(0, 0, 1)); return;
      case '<<':
        a.emit(form('lslv', 'lslv32')(0, 0, 1));
        return;
      case '>>':
        // Logical shift for unsigned integers, arithmetic for signed.
        a.emit(unsigned ? form('lsrv', 'lsrv32')(0, 0, 1) : form('asrv', 'asrv32')(0, 0, 1));
        return;
      default:
        this.compare(op, node, unsigned);
    }
  },

  /** @param {string} op @param {any} e @param {boolean} [unsigned] */

  compare(op, e, unsigned = false) {
    const a = this.a;
    /** @type {Record<string, number>} */
    const map = unsigned ? {
      '==': this.enc.COND.EQ, '!=': this.enc.COND.NE, '<': this.enc.COND.CC, '<=': this.enc.COND.LS,
      '>': this.enc.COND.HI, '>=': this.enc.COND.CS,
      '===': this.enc.COND.EQ, '!==': this.enc.COND.NE,
    } : {
      '==': this.enc.COND.EQ, '!=': this.enc.COND.NE, '<': this.enc.COND.LT, '<=': this.enc.COND.LE,
      '>': this.enc.COND.GT, '>=': this.enc.COND.GE,
      '===': this.enc.COND.EQ, '!==': this.enc.COND.NE,
    };
    const cond = map[op];
    if (cond === undefined) throw new CompileError(`unsupported operator '${op}'`, e);
    a.emit(this.enc.cmpReg(0, 1));
    const yes = this.label('cmpt');
    a.movImm(0, 1);
    a.bcond(cond, yes);
    a.movImm(0, 0);
    a.label(yes);
  },

  /**
   * Allocate an array on the heap and fill it with the initializer values.
   * @param {any} e arrayinit node (`items` for Java/Kotlin, `elems` for C++)
   * @param {Fn} fn
   */
  emitArrayInit(e, fn, typeOverride) {
    const a = this.a;
    const items = e.items || e.elems || [];
    if (items.length > 4095) throw new CompileError('array initializer has more than 4095 elements', e);
    // `new uint32_t[]{...}` and friends lay their elements out at the C width;
    // an untyped aggregate `{...}` stays word-sized.
    const typeText = typeOverride || e.type;
    const width = typeText ? this.elemStorageWidth(typeText) : 8;
    a.movImm(0, items.length * width + width);
    a.bl('__malloc');
    a.emit(this.enc.strPre(0, 31, -16));           // [sp] = array
    for (let i = 0; i < items.length; i++) {
      this.expr(items[i], fn);
      if (width !== 8) this.truncToType(typeText);
      a.emit(this.enc.ldr(1, 31, 0));
      this.emitElemStore(0, 1, i * width, width);
    }
    a.emit(this.enc.ldrPost(0, 31, 16));
    return 'ptr';
  },

  /**
   * Lexicographic string comparison via __strcmp.
   * @param {any} e @param {Fn} fn
   */
  strcmp(e, fn) {
    const a = this.a;
    this.expr(e.left, fn);
    a.emit(this.enc.strPre(0, 31, -16));
    this.expr(e.right, fn);
    a.emit(this.enc.movReg(1, 0));
    a.emit(this.enc.ldrPost(0, 31, 16));
    a.bl('__strcmp');
    a.emit(this.enc.cmpImm(0, 0));
    const yes = this.label('streq');
    a.movImm(0, 1);
    a.bcond(e.op === '==' ? this.enc.COND.EQ : this.enc.COND.NE, yes);
    a.movImm(0, 0);
    a.label(yes);
    return 'int';
  },

  /**
   * Concatenate up to 8 parts into a scratch buffer using __strcat/__intcat.
   * @param {any} e @param {Fn} fn
   */
  concat(e, fn) {
    /** @type {any[]} */
    const parts = [];
    const flat = (n) => {
      if (n.kind === 'binary' && n.op === '+') { flat(n.left); flat(n.right); }
      else parts.push(n);
    };
    flat(e);
    if (parts.length > 16) throw new CompileError('string concatenation with more than 16 parts', e);

    const a = this.a;
    const bufOff = this.pool.scratch(1024);
    a.emit(this.enc.stpPre(19, 20, 31, -16));
    a.addr(19, this.dataVaddr + bufOff);
    a.emit(this.enc.movReg(20, 19));

    for (const p of parts) {
      this.expr(p, fn);
      a.emit(this.enc.movReg(1, 0));
      a.emit(this.enc.movReg(0, 20));
      a.bl(this.exprType(p, fn) === 'string' ? '__strcat' : '__intcat');
      a.emit(this.enc.movReg(20, 0));
    }
    a.emit(this.enc.movReg(0, 19));          // result is the buffer start, not the cursor
    a.emit(this.enc.ldpPost(19, 20, 31, 16));
    return 'string';
  },

  /** True when `addrOf()` can produce a stable address for an expression. */
  isAddressableExpr(e, fn) {
    if (!e) return false;
    switch (e.kind) {
      case 'var':
        return e.name !== 'nullptr' && e.name !== 'NULL';
      case 'member':
      case 'index':
      case 'str':
        return true;
      case 'unary':
        return e.op === '*' || e.op === '&';
      case 'call':
        return !!this.refReturnInner(e, fn);
      default:
        return false;
    }
  },

  /**
   * Emit and marshal call arguments following the AAPCS64 subset we use:
   * the first 8 integer arguments go in x0..x7, the rest are written to the
   * caller's stack at [sp + (i-8)*8]. `thisExpr`, when given, occupies the
   * first register (x0) and shifts every user argument by one slot.
   *
   * Returns the number of register arguments pushed; the caller must pop that
   * many with `ldrPost` before the `bl`, then call `emitStackCleanup()` after
   * it to release any stack-argument area.
   *
   * @param {any[]} args user argument expressions
   * @param {any[]|undefined} params declared parameters (for coercions)
   * @param {Fn} fn
   * @param {any|null} thisExpr implicit receiver expression, if any
   * @returns {number}
   */
  emitArgs(args, params, fn, thisExpr = null, thisAdjust = 0) {
    const a = this.a;
    // Fill omitted trailing arguments from C++ default arguments.
    if (params && args.length < params.length) {
      const filled = args.slice();
      for (let i = args.length; i < params.length; i++) {
        const p = params[i];
        if (p && p.default) filled.push(p.default);
        else break;
      }
      args = filled;
    }
    const base = thisExpr ? 1 : 0;
    const n = args.length + base;
    const extras = Math.max(0, n - 8);
    if (extras > 0) a.emit(this.enc.subImm(31, 31, align(extras * 8, 16)));
    /** Evaluate ABI argument `j` (0 == this when present). */
    const emitOne = (j) => {
      const isThis = base && j === 0;
      const e = isThis ? thisExpr : args[j - base];
      if (isThis) {
        // `a.set(...)` where `a` is an inline object (an array element or a
        // nested field) must pass the address of the object, not the word
        // stored at that address. objectAddress handles both that case and
        // plain object-pointer receivers.
        this.objectAddress(e, fn);
        // A method inherited from a secondary base expects `this` to point at
        // its own subobject, not the start of the derived object.
        if (thisAdjust) a.emit(this.enc.addImm(0, 0, thisAdjust));
        return;
      }
      const p = params && params[j - base];
      // Implicit conversion to a class parameter: `f("literal")` where the
      // parameter is `const std::string&` constructs a temporary with the
      // class's one-argument converting constructor. Class values are passed
      // as object addresses, so the temporary pointer is the argument.
      if (p) {
        const inner = stripRefType(p.type);
        const pClass = String(p.type).includes('*')
          ? null
          : this.resolveClassType(inner);
        if (pClass) {
          const argClass = this.objectClass(e, fn);
          const compatible = argClass && (argClass === pClass ||
            this.isDerivedClass(argClass, pClass));
          if (debug('DEBUG_CONV')) process.stderr.write(`CONV ptype=${p.type} inner=${inner} pClass=${pClass} argKind=${e&&e.kind} argName=${e&&e.name} callee=${e&&e.callee&&(e.callee.name||e.callee.kind)} argClass=${argClass} compatible=${compatible}\n`);
          // A class-valued argument is already an object address. Do not try a
          // converting constructor: a copy/move constructor reached this way
          // would re-enter argument marshalling with the same expression
          // forever (Node's `Persistent<T>` triggers this). If the spelling is
          // merely an unresolved template specialization, pass the address.
          if (!compatible && !argClass) {
            const ctor = this.selectConvertingCtor(pClass, e, fn);
            if (ctor) {
              this.emitAllocAndCtor(pClass, [e], fn, ctor);
              return;
            }
          }
          // A class-valued argument (including a by-value call result) is
          // already represented by an object address, which is exactly what a
          // class reference parameter receives.
          if (this.objectClass(e, fn)) {
            this.objectAddress(e, fn);
            return;
          }
        }
      }
      // C++ reference parameters receive the referent address, not its value.
      if (p && isRefType(p.type)) {
        if (this.isAddressableExpr(e, fn)) {
          this.addrOf(e, fn);
          return;
        }
        // Binding a reference to a temporary: materialise the value in a
        // scratch slot and pass that slot's address. Without this, expressions
        // such as bit_cast<T>(a * b) fail because `a * b` has no address.
        const off = this.pool.scratch(8);
        const t = this.expr(e, fn);
        if (t === 'float') a.emit(this.enc.fmovToGpr(11, 0));
        a.addr(9, this.dataVaddr + off);
        a.emit(this.enc.str(t === 'float' ? 11 : 0, 9, 0));
        a.addr(0, this.dataVaddr + off);
        return;
      }
      // By-value class arguments pass the object address; the callee clones it.
      if (p && this.valueClassName(p.type)) {
        this.objectAddress(e, fn);
        return;
      }
      const t = this.expr(e, fn);
      const pt = p ? typeOfName(p.type) : 'int';
      if (pt === 'float') this.coerce(t, 'float');
      else if (t === 'float' && pt === 'int') this.coerce(t, 'int');
    };
    // Stack-passed arguments live above the register spill area.
    for (let j = 8; j < n; j++) {
      emitOne(j);
      a.emit(this.enc.stur(0, 31, (j - 8) * 8));
    }
    // Register arguments: push in order, then pop into x0.. so the first
    // argument ends up in x0.
    const regs = Math.min(n, 8);
    for (let j = 0; j < regs; j++) {
      emitOne(j);
      a.emit(this.enc.strPre(0, 31, -16));
    }
    for (let j = regs - 1; j >= 0; j--) a.emit(this.enc.ldrPost(j, 31, 16));
    this.pendingStackArgs = extras > 0 ? align(extras * 8, 16) : 0;
    return regs;
  },

  emitStackCleanup() {
    const adj = this.pendingStackArgs || 0;
    if (adj) this.a.emit(this.enc.addImm(31, 31, adj));
    this.pendingStackArgs = 0;
  },

  /**
   * Built-in C stdio subset: `printf` with a literal format, plus `puts` and
   * `putchar`. Formatting is resolved at compile time so no runtime parser is
   * needed.
   * @param {any} e @param {Fn} fn
   */
  printf(e, fn) {
    const a = this.a;
    const args = e.args || [];
    const fmt = args[0];
    if (!fmt || fmt.kind !== 'str') {
      throw new CompileError('printf requires a string literal format', e);
    }
    const text = String(fmt.value || '');
    let argIndex = 1;
    let literal = '';
    const flush = () => { if (literal) { this.emitLiteral(literal); literal = ''; } };
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch !== '%') { literal += ch; continue; }
      if (text[i + 1] === '%') { literal += '%'; i++; continue; }
      let j = i + 1;
      while (j < text.length && /[-+ #0-9.*]/.test(text[j])) j++;
      const mods = text.slice(i + 1, j);
      // Field width and zero padding. Only right-justified output is needed by
      // the C code we compile; `-` is ignored.
      const flagPart = (/^[-+ #0]*/.exec(mods) || [''])[0];
      const widthPart = /^\d+/.exec(mods.slice(flagPart.length));
      const width = widthPart ? Math.min(64, parseInt(widthPart[0], 10)) : 0;
      const padChar = flagPart.includes('0') && !flagPart.includes('-') ? 48 : 32;
      while (j < text.length && /[hljztL]/.test(text[j])) j++;
      const spec = text[j];
      if (spec === undefined) { literal += '%'; break; }
      flush();
      const arg = args[argIndex++];
      /** Emit an integer conversion with its width/pad in x1/x2. */
      const intCall = (label) => {
        a.movImm(1, width);
        a.movImm(2, padChar);
        a.bl(label);
      };
      if (spec === 's') {
        if (arg) { this.expr(arg, fn); a.bl('__print_str'); }
      } else if (spec === 'c') {
        if (arg) { this.expr(arg, fn); a.bl('__print_char'); }
      } else if (spec === 'd' || spec === 'i') {
        if (arg) {
          const t = this.expr(arg, fn);
          if (t === 'float') this.coerce(t, 'int');
          intCall('__print_int');
        }
      } else if (spec === 'u') {
        if (arg) {
          const t = this.expr(arg, fn);
          if (t === 'float') this.coerce(t, 'int');
          intCall('__print_uint');
        }
      } else if (spec === 'x' || spec === 'X' || spec === 'o') {
        if (arg) {
          const t = this.expr(arg, fn);
          if (t === 'float') this.coerce(t, 'int');
          intCall(spec === 'x' ? '__print_hex' : spec === 'X' ? '__print_HEX' : '__print_oct');
        }
      } else if (spec === 'p') {
        if (arg) { this.expr(arg, fn); a.bl('__print_ptr'); }
      } else if (spec === 'f' || spec === 'F') {
        if (arg) {
          const t = this.expr(arg, fn);
          this.coerce(t, 'float');
          const m = /\.(\d+)/.exec(mods);
          const prec = m ? Math.max(0, Math.min(9, parseInt(m[1], 10))) : 6;
          a.movImm(1, prec);
          a.bl('__print_float');
        }
      } else {
        throw new CompileError(`printf conversion '%${spec}' is not supported`, e);
      }
      i = j;
    }
    flush();
    a.movImm(0, 0);
    return 'int';
  },

  /** Built-in `puts`: print a string followed by a newline. */

  print(e, fn, newline) {
    const a = this.a;
    if (e.args.length > 1) throw new CompileError('print takes at most one argument', e);
    if (e.args.length === 0) {
      this.emitLiteral(newline ? '\n' : '');
      return 'int';
    }
    const arg = e.args[0];
    const type = this.exprType(arg, fn);
    const isCharArray = this.isCharArrayExpr(arg, fn);
    if (type === 'float') {
      throw new CompileError('printing floating point values is not supported', e);
    }

    // Constant-fold pure literals (common case, keeps .rodata tiny).
    if (arg.kind === 'str' && !arg.value.includes('\0')) {
      this.emitLiteral(newline ? arg.value + '\n' : arg.value);
      return 'int';
    }

    this.expr(arg, fn);
    const numericChar = this.isNumericCharExpr(arg, fn);
    // Integer printing is width/pad in x1/x2 (see printf below); println
    // supplies none, so zero width and space padding must be explicit.
    if (!(isCharArray || type === 'string') && !(type === 'char' && !numericChar)) {
      a.movImm(1, 0);
      a.movImm(2, 32);
    }
    a.bl(isCharArray || type === 'string' ? '__print_str'
      : type === 'char' && !numericChar ? '__print_char' : '__print_int');
    if (newline) this.emitLiteral('\n');
    return 'int';
  },

  /**
   * Lower a `stream << value` chain to freestanding print calls. The left
   * operand of the outermost insertion may itself be an insertion, which is
   * emitted first so values are printed in source order.
   * @param {any} e @param {Fn} fn
   * @returns {'int'}
   */
  emitStreamInsert(e, fn) {
    const a = this.a;
    if (e.left && e.left.kind === 'binary' && e.left.op === '<<' &&
        this.streamClassOf(e.left.left, fn)) {
      this.emitStreamInsert(e.left, fn);
    }
    const right = e.right;
    const manipulator = right && (right.kind === 'var' || right.kind === 'member')
      ? right.name : null;
    if (manipulator === 'endl') {
      this.emitLiteral('\n');
      a.movImm(0, 0);
      return 'int';
    }
    if (manipulator === 'flush') {
      a.movImm(0, 0);
      return 'int';
    }
    if (manipulator === 'ends') {
      a.movImm(0, 0);
      return 'int';
    }
    const t = this.exprType(right, fn);
    if (t === 'string') {
      this.expr(right, fn);
      a.bl('__print_str');
    } else if (t === 'char') {
      this.expr(right, fn);
      a.bl('__print_char');
    } else {
      const cls = this.objectClass(right, fn);
      const isStringClass = cls &&
        /(?:^|::)string$/.test(String(cls).replace(/<.*$/, ''));
      if (isStringClass) {
        this.expr(right, fn);
        const off = this.classFieldOffset(cls, 'p');
        if (off >= 0) a.emit(this.enc.ldr(0, 0, off));
        a.bl('__print_str');
      } else {
        this.expr(right, fn);
        if (t === 'float') this.coerce('float', 'int');
        a.movImm(1, 0);          // zero field width ...
        a.movImm(2, 32);         // ... and space padding
        a.bl('__print_int');
      }
    }
    a.movImm(0, 0);
    return 'int';
  },

  /**
   * Dotted/qualified name of a var/member chain, or null for other nodes.
   * Namespace bodies are flattened during front-end lowering, so `ns::Name`
   * arrives as a member expression chain and this reconstructs the spelling.
   * @param {any} e @returns {string|null}
   */
  qualifiedExprName(e) {
    if (!e) return null;
    if (e.kind === 'var') return e.name;
    if (e.kind === 'member') {
      const base = this.qualifiedExprName(e.object);
      return base ? `${base}::${e.name}` : null;
    }
    return null;
  },

  /**
   * True for `std::move(x)` / `std::forward<T>(x)`. Neither is a real call in
   * this execution model: values are always represented by pointers, so the
   * operation is the identity. Recognizing it also lets overload resolution
   * and member access see through the wrapper.
   * @param {any} e
   */
  isMoveForwardCall(e) {
    if (!e || e.kind !== 'call' || !e.callee || !e.args || e.args.length !== 1) {
      return false;
    }
    const name = this.qualifiedExprName(e.callee) || '';
    if (!/(?:^|::)(?:move|forward)$/.test(name)) return false;
    return name === 'move' || name === 'forward' ||
      /(?:^|::)std::(?:move|forward)$/.test(name);
  },

  /**
   * `Class::member` where `Class` is a type name rather than a value.
   * @param {any} e @param {Fn|null} [fn] @returns {any|null}
   */
  qualifiedStaticMember(e, fn = null) {
    if (!e || e.kind !== 'member' || !e.object) return null;
    if (!this.classMap) return null;
    // A local type alias stands for its target: `using I = internal::Internals;
    // I::kOddballType`. Resolve the alias before looking the class up.
    let objName = e.object.kind === 'var' ? e.object.name : null;
    if (objName && fn && fn.typeAliases && fn.typeAliases.has(objName)) {
      objName = this.baseTypeName(fn.typeAliases.get(objName));
    }
    if (objName) {
      const alias = this.canonicalBase(objName);
      if (this.classMap.has(objName)) {
        return this.staticMemberFor(objName, e.name);
      }
      const resolved = this.resolveClassType(alias);
      if (resolved) return this.staticMemberFor(resolved, e.name);
    }
    // Nested namespace qualification: `unibrow::Latin1::kMaxChar`. Namespaces
    // are flattened, so the last qualifier names the class.
    const q = this.qualifiedExprName(e);
    if (!q) return null;
    const parts = String(q).replace(/\s*::\s*/g, '::').split('::');
    if (parts.length < 2) return null;
    const cls = parts.slice(0, -1).join('::');
    const short = cls.replace(/^.*::/, '');
    const name = this.classMap.has(cls) ? cls
      : (this.classMap.has(short) ? short : null);
    return name ? this.staticMemberFor(name, e.name) : null;
  },

  /** Raw (unnormalised) return type of a call expression, or null. */

  callReturnRaw(e, fn) {
    if (!e || e.kind !== 'call' || !e.callee) return null;
    const f = this.resolveCallTarget(e.callee, e.args || [], fn, 'function',
      e.templateArgs || null);
    return f ? (f.retType || null) : null;
  },
};
