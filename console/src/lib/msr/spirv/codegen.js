/**
 * MIR -> SPIR-V binary generator.
 *
 * The module uses the SPIR-V 1.4 kernel (OpenCL) environment: one generic
 * 64-bit address space, `Physical64` addressing and the `GenericPointer`
 * capability. MIR integers, pointers and function addresses are all 64-bit
 * values, so the emitter represents every integer/pointer SSA value as a
 * `%u64`. Floats keep `%f32`/`%f64`, and `i1` comparison results become
 * `%bool` so branches, selects and `OpPhi` stay legal.
 *
 * Memory is expressed through integer addresses: `alloca` and `addr` convert
 * a Function/CrossWorkgroup pointer to `%u64`, `gep` is 64-bit address
 * arithmetic, and loads/stores convert back to a `Generic` pointer with the
 * storage width implied by the MIR type. Aggregate copies use `OpCopyMemory`
 * over an `[N x u8]` view of both sides.
 *
 * The MIR entry function is wrapped in a void kernel because SPIR-V entry
 * points cannot return a value. Unsupported constructs (function addresses,
 * indirect calls, variadic calls, pointer-bearing global initializers) throw a
 * `MirCodegenError`; nothing is silently stubbed.
 *
 * This module is portable and performs no I/O.
 */

import { MirCodegenError } from '../errors.js';
import { findEntry } from '../mir/emit.js';
import { flattenInitializer, utf8Bytes } from '../mir/initdata.js';
import {
  typeWidth, isAggregate, isFloat, isInt, isPtr, isVoid, pointee, typeName,
} from '../mir/types.js';
import { instructionProduces, instructionType } from '../mir/ir.js';

/* ---------------------------------------------------------------- opcodes */

const OP = Object.freeze({
  OpCapability: 17,
  OpExtension: 10,
  OpMemoryModel: 14,
  OpEntryPoint: 15,
  OpName: 5,
  OpDecorate: 71,
  OpTypeVoid: 19,
  OpTypeBool: 20,
  OpTypeInt: 21,
  OpTypeFloat: 22,
  OpTypeArray: 28,
  OpTypePointer: 32,
  OpTypeFunction: 33,
  OpConstantTrue: 41,
  OpConstantFalse: 42,
  OpConstant: 43,
  OpConstantComposite: 44,
  OpConstantNull: 46,
  OpVariable: 59,
  OpFunction: 54,
  OpFunctionParameter: 55,
  OpFunctionEnd: 56,
  OpFunctionCall: 57,
  OpLabel: 248,
  OpLoad: 61,
  OpStore: 62,
  OpCopyMemory: 63,
  OpCopyObject: 83,
  OpConvertPtrToU: 117,
  OpConvertUToPtr: 120,
  OpIAdd: 128,
  OpISub: 130,
  OpIMul: 132,
  OpUDiv: 134,
  OpSDiv: 135,
  OpUMod: 137,
  OpSRem: 138,
  OpFAdd: 129,
  OpFSub: 131,
  OpFMul: 133,
  OpFDiv: 136,
  OpFRem: 140,
  OpFNegate: 127,
  OpFConvert: 115,
  OpBitcast: 124,
  OpConvertSToF: 111,
  OpConvertUToF: 112,
  OpConvertFToS: 110,
  OpConvertFToU: 109,
  OpSConvert: 114,
  OpUConvert: 113,
  OpSNegate: 126,
  OpNot: 200,
  OpShiftRightLogical: 194,
  OpShiftRightArithmetic: 195,
  OpShiftLeftLogical: 196,
  OpBitwiseOr: 197,
  OpBitwiseXor: 198,
  OpBitwiseAnd: 199,
  OpLogicalOr: 166,
  OpLogicalAnd: 167,
  OpLogicalEqual: 164,
  OpLogicalNot: 168,
  OpLogicalNotEqual: 165,
  OpSelect: 169,
  OpIEqual: 170,
  OpINotEqual: 171,
  OpUGreaterThan: 172,
  OpSGreaterThan: 173,
  OpUGreaterThanEqual: 174,
  OpSGreaterThanEqual: 175,
  OpULessThan: 176,
  OpSLessThan: 177,
  OpULessThanEqual: 178,
  OpSLessThanEqual: 179,
  OpFOrdEqual: 180,
  OpFOrdNotEqual: 182,
  OpFOrdLessThan: 184,
  OpFOrdGreaterThan: 186,
  OpFOrdLessThanEqual: 188,
  OpFOrdGreaterThanEqual: 190,
  OpOrdered: 162,
  OpUnordered: 163,
  OpPhi: 245,
  OpBranch: 249,
  OpBranchConditional: 250,
  OpReturn: 253,
  OpReturnValue: 254,
  OpUnreachable: 255,
});

const CAP = Object.freeze({
  Addresses: 4,
  Linkage: 5,
  Kernel: 6,
  Float64: 10,
  Int64: 11,
  GenericPointer: 38,
  Int8: 39,
});

const STORAGE = Object.freeze({
  CrossWorkgroup: 5,
  Function: 7,
  Generic: 8,
});

const ADDRESSING_PHYSICAL64 = 2;
const MEMORY_OPENCL = 2;
const EXECUTION_KERNEL = 6;
const DECORATION_LINKAGE_ATTRIBUTES = 41;
const LINKAGE_IMPORT = 1;
const LINKAGE_EXPORT = 0;

/* --------------------------------------------------------------- encoding */

/** @param {string} s @returns {number[]} */
function stringWords(s) {
  const bytes = [...utf8Bytes(String(s)), 0];
  while (bytes.length % 4) bytes.push(0);
  const words = [];
  for (let i = 0; i < bytes.length; i += 4) {
    words.push((bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) |
      (bytes[i + 3] << 24)) >>> 0);
  }
  return words;
}

/** @param {number} opcode @param {number[]} operands */
function wordStream(opcode, operands) {
  return [((operands.length + 1) << 16 | opcode) >>> 0,
    ...operands.map((x) => Number(x) >>> 0)];
}

/* ----------------------------------------------------------- type states */

/** @param {string} kind */
function intBits(kind) {
  switch (kind) {
    case 'i1': return 1;
    case 'i8': case 'u8': return 8;
    case 'i16': return 16;
    case 'i32': return 32;
    default: return 64;
  }
}

/** @param {any} t */
function isSignedInt(t) {
  return !!t && /^i\d+$/.test(t.kind);
}

/** @param {any} t @param {number} id */
function valueType(t, types) {
  if (!t || isVoid(t)) return types.void();
  if (t.kind === 'i1') return types.bool();
  if (isFloat(t)) return t.kind === 'f32' ? types.f32() : types.f64();
  // Integers, pointers, function references and aggregate addresses all live
  // in one 64-bit word.
  return types.u64();
}

/** @param {any} t @param {any} types @returns {number} storage element type */
function storageType(t, types) {
  if (!t) return types.u64();
  if (isAggregate(t)) return types.arrayOf(Math.max(1, typeWidth(t)));
  switch (t.kind) {
    case 'i1': return types.u64();
    case 'i8': case 'u8': return types.u8();
    case 'i16': return types.u16();
    case 'i32': return types.u32();
    case 'i64': case 'u64': case 'ptr': case 'func': return types.u64();
    case 'f32': return types.f32();
    case 'f64': return types.f64();
    default: return types.u64();
  }
}

/**
 * The SPIR-V type table, constant pool and per-module instruction sections.
 * Types are allocated lazily; the final module puts every type/constant before
 * the first function even though function emission creates them.
 */
class ModuleWriter {
  constructor() {
    this.nextId = 1;
    this.capabilities = [];
    this.extensions = [];
    this.memoryModel = [];
    this.entryPoints = [];
    this.debug = [];
    this.annotations = [];
    this.globals = [];
    this.functions = [];
    this.constants = [];

    this._types = new Map();
    this._consts = new Map();
    this.needsFloat64 = false;
    this.needsLinkage = false;
  }

  id() {
    return this.nextId++;
  }

  /** @param {number[]} list @param {number} opcode @param {number[]} operands */
  emit(list, opcode, operands) {
    list.push(...wordStream(opcode, operands));
  }

  /** @param {number} opcode @param {number[]} operands */
  cap(opcode, operands) {
    this.emit(this.capabilities, opcode, operands);
  }

  name(target, text) {
    this.emit(this.debug, OP.OpName, [target, ...stringWords(text)]);
  }

  decorateLinkage(target, text, kind) {
    this.needsLinkage = true;
    this.emit(this.annotations, OP.OpDecorate,
      [target, DECORATION_LINKAGE_ATTRIBUTES, ...stringWords(text),
        kind === 'Import' ? LINKAGE_IMPORT : LINKAGE_EXPORT]);
  }

  // ------------------------------------------------------------- types

  void() {
    return this._basic('void', () => {
      const id = this.id();
      this.emit(this._typeList(), OP.OpTypeVoid, [id]);
      return id;
    });
  }

  bool() {
    return this._basic('bool', () => {
      const id = this.id();
      this.emit(this._typeList(), OP.OpTypeBool, [id]);
      return id;
    });
  }

  u8() { return this.int(8); }
  u16() { return this.int(16); }
  u32() { return this.int(32); }
  u64() { return this.int(64); }

  int(bits) {
    return this._basic(`int:${bits}`, () => {
      const id = this.id();
      this.emit(this._typeList(), OP.OpTypeInt, [id, bits, 0]);
      return id;
    });
  }

  f32() {
    return this._basic('float:32', () => {
      const id = this.id();
      this.emit(this._typeList(), OP.OpTypeFloat, [id, 32]);
      return id;
    });
  }

  f64() {
    this.needsFloat64 = true;
    return this._basic('float:64', () => {
      const id = this.id();
      this.emit(this._typeList(), OP.OpTypeFloat, [id, 64]);
      return id;
    });
  }

  arrayOf(size) {
    return this._basic(`array:${size}`, () => {
      const u8 = this.u8();
      const len = this.constInt(this.u64(), size, 64);
      const id = this.id();
      this.emit(this._typeList(), OP.OpTypeArray, [id, u8, len]);
      return id;
    });
  }

  ptr(storage, elem) {
    return this._basic(`ptr:${storage}:${elem}`, () => {
      const id = this.id();
      this.emit(this._typeList(), OP.OpTypePointer, [id, storage, elem]);
      return id;
    });
  }

  fn(ret, params) {
    const key = `fn:${ret}(${params.join(',')})`;
    return this._basic(key, () => {
      const id = this.id();
      this.emit(this._typeList(), OP.OpTypeFunction, [id, ret, ...params]);
      return id;
    });
  }

  /** @param {string} key @param {() => number} make */
  _basic(key, make) {
    const found = this._types.get(key);
    if (found !== undefined) return found;
    const id = make();
    this._types.set(key, id);
    return id;
  }

  _typeList() {
    return this.constants;
  }

  // ---------------------------------------------------------- constants

  constBool(value) {
    const key = `bool:${value ? 1 : 0}`;
    const found = this._consts.get(key);
    if (found !== undefined) return found;
    const type = this.bool();
    const id = this.id();
    this.emit(this.constants, value ? OP.OpConstantTrue : OP.OpConstantFalse,
      [type, id]);
    this._consts.set(key, id);
    return id;
  }

  constInt(type, value, bits) {
    const v = BigInt.asUintN(bits, BigInt(value ?? 0));
    const key = `int:${type}:${v.toString(16)}`;
    const found = this._consts.get(key);
    if (found !== undefined) return found;
    const id = this.id();
    const operands = [type, id];
    if (bits > 32) {
      operands.push(Number(v & 0xffffffffn) >>> 0,
        Number((v >> 32n) & 0xffffffffn) >>> 0);
    } else {
      operands.push(Number(v) >>> 0);
    }
    this.emit(this.constants, OP.OpConstant, operands);
    this._consts.set(key, id);
    return id;
  }

  constU64(value) {
    return this.constInt(this.u64(), BigInt.asUintN(64, BigInt(value ?? 0)), 64);
  }

  constFloat(type, kind, value) {
    const view = new DataView(new ArrayBuffer(8));
    if (kind === 'f32') view.setFloat32(0, Number(value) || 0, false);
    else view.setFloat64(0, Number(value) || 0, false);
    const bits = kind === 'f32' ? view.getUint32(0, false) : view.getBigUint64(0, false);
    const key = `float:${kind}:${bits.toString(16)}`;
    const found = this._consts.get(key);
    if (found !== undefined) return found;
    const id = this.id();
    const operands = [type, id];
    if (kind === 'f64') {
      operands.push(Number(bits & 0xffffffffn) >>> 0,
        Number((bits >> 32n) & 0xffffffffn) >>> 0);
    } else {
      operands.push(Number(bits) >>> 0);
    }
    this.emit(this.constants, OP.OpConstant, operands);
    this._consts.set(key, id);
    return id;
  }

  constNull(type) {
    const key = `null:${type}`;
    const found = this._consts.get(key);
    if (found !== undefined) return found;
    const id = this.id();
    this.emit(this.constants, OP.OpConstantNull, [type, id]);
    this._consts.set(key, id);
    return id;
  }

  constComposite(type, constituents) {
    const key = `composite:${type}:${constituents.join(',')}`;
    const found = this._consts.get(key);
    if (found !== undefined) return found;
    const id = this.id();
    this.emit(this.constants, OP.OpConstantComposite,
      [type, id, ...constituents]);
    this._consts.set(key, id);
    return id;
  }

  /** Constant for one MIR scalar value of `type`. */
  constFor(type, value) {
    if (!type || type.kind === 'i1') return this.constBool(!!value);
    if (isFloat(type)) {
      return this.constFloat(valueType(type, this), type.kind, value);
    }
    if (isPtr(type)) {
      if (BigInt(value ?? 0) !== 0n) {
        throw new MirCodegenError(
          'spirv codegen: non-null pointer constant cannot be encoded');
      }
      return this.constU64(0);
    }
    return this.constU64(value);
  }

  /** Constant of a storage scalar type, used by global initializers. */
  constStored(type, value) {
    if (type === this.f32()) {
      return this.constFloat(type, 'f32', value);
    }
    if (type === this.f64()) {
      return this.constFloat(type, 'f64', value);
    }
    const bits = type === this.u8() ? 8 : type === this.u16() ? 16
      : type === this.u32() ? 32 : 64;
    return this.constInt(type, value, bits);
  }
}

/* -------------------------------------------------------------- helpers */

/** @param {any} g */
function globalByteCount(g) {
  if (g.kind === 'bytes') {
    return Math.max(1, g.count ?? (utf8Bytes(String(g.bytes || '')).length + 1));
  }
  return Math.max(1, typeWidth(g.type));
}

/**
 * Build a byte-array constant. Returns `OpConstantNull` for an all-zero image
 * so large zero-initialised globals stay cheap.
 * @param {any} writer @param {number} arrayType @param {Uint8Array} bytes
 */
function arrayConstant(writer, arrayType, bytes) {
  if (bytes.every((b) => b === 0)) return writer.constNull(arrayType);
  const u8 = writer.u8();
  const elems = [...bytes].map((b) => writer.constInt(u8, b, 8));
  return writer.constComposite(arrayType, elems);
}

/**
 * Emit a global variable, its name and (for imports) its linkage decoration.
 * @param {any} writer @param {any} g
 */
function emitGlobal(writer, g) {
  const array = g.kind === 'bytes' || isAggregate(g.type);
  const count = array ? globalByteCount(g) : 0;
  const elem = array ? writer.arrayOf(count) : storageType(g.type, writer);
  const ptr = writer.ptr(STORAGE.CrossWorkgroup, elem);
  const id = writer.id();
  const external = !!g.external || g.linkage === 'external';

  if (external) {
    writer.decorateLinkage(id, g.name, 'Import');
    writer.emit(writer.globals, OP.OpVariable,
      [ptr, id, STORAGE.CrossWorkgroup]);
  } else {
    let init;
    if (array) {
      const bytes = g.kind === 'bytes'
        ? flattenInitializer({ kind: 'bytes', value: g.bytes || '' },
          { kind: 'i8' }, count, 'spirv')
        : flattenInitializer(g.init, g.type, count, 'spirv');
      init = arrayConstant(writer, elem, bytes);
    } else if (g.init && g.init.kind === 'int') {
      init = writer.constStored(elem, g.init.value);
    } else if (g.init && g.init.kind === 'float') {
      init = writer.constStored(elem, g.init.value);
    } else if (g.init && g.init.kind === 'zero') {
      init = writer.constNull(elem);
    } else {
      // Pointer-bearing or otherwise non-constant images have no SPIR-V
      // variable initializer form.
      throw new MirCodegenError(
        `spirv codegen: global '${g.name}' has a non-constant initializer ` +
        `(${g.init?.kind ?? 'missing'})`);
    }
    writer.emit(writer.globals, OP.OpVariable,
      [ptr, id, STORAGE.CrossWorkgroup, init]);
  }
  writer.name(id, g.name);
  return { id, elem, array, count };
}

/**
 * Collect the functions reachable from `entry` through direct calls.
 * @param {any} entry @param {any[]} functions
 */
function reachableFunctions(entry, functions) {
  const byName = new Map(functions.map((f) => [f.name, f]));
  const seen = new Set();
  const stack = [entry];
  while (stack.length) {
    const fn = stack.pop();
    if (!fn || seen.has(fn)) continue;
    seen.add(fn);
    for (const b of fn.blocks) {
      for (const ins of b.instrs) {
        if (ins.op === 'call' && !ins.calleeValue) {
          const next = byName.get(String(ins.callee));
          if (next) stack.push(next);
        }
      }
    }
  }
  return seen;
}

/** @param {Set<any>} functions @returns {Set<string>} */
function referencedGlobals(functions) {
  const out = new Set();
  for (const fn of functions) {
    for (const b of fn.blocks) {
      for (const ins of b.instrs) {
        if (ins.op === 'addr') out.add(ins.global);
      }
    }
  }
  return out;
}

/* -------------------------------------------------------------- functions */

/** @param {any} fn @param {any} writer @param {Map<string, any>} fnIds @param {Map<string, any>} globals */
function makeContext(fn, writer, fnIds, globals) {
  /** @type {Map<string, any>} */
  const defs = new Map();
  /** @type {Map<string, any>} */
  const defTypes = new Map();
  /** @type {Map<string, number>} */
  const resultIds = new Map();
  /** @type {Map<string, number>} */
  const labels = new Map();

  for (const p of fn.params || []) defTypes.set(p.id, p.type);
  for (const b of fn.blocks) {
    labels.set(b.label, writer.id());
    for (const ins of b.instrs) {
      if (ins.id) {
        defs.set(ins.id, ins);
        defTypes.set(ins.id, instructionType(ins));
      }
      if (instructionProduces(ins.op) &&
        !(ins.op === 'call' && ins.retType && isVoid(ins.retType))) {
        resultIds.set(ins.id, writer.id());
      }
    }
  }
  for (const p of fn.params || []) resultIds.set(p.id, writer.id());

  return { fn, writer, fnIds, globals, defs, defTypes, resultIds, labels };
}

/** @param {string} id @param {any} ctx */
function valueId(id, ctx) {
  const ins = ctx.defs.get(id);
  if (ins && ins.op === 'const') {
    return ctx.writer.constFor(ins.type, ins.value);
  }
  const out = ctx.resultIds.get(id);
  if (out === undefined) {
    throw new MirCodegenError(
      `spirv codegen: value ${id} has no id`, ctx.fn);
  }
  return out;
}

/** @param {string} id @param {any} ctx */
function typeOfValue(id, ctx) {
  const t = ctx.defTypes.get(id);
  if (!t) throw new MirCodegenError(
    `spirv codegen: no type for ${id}`, ctx.fn);
  return t;
}

/** @param {string} id @param {any} ctx */
function blockId(id, ctx) {
  const out = ctx.labels.get(id);
  if (out === undefined) {
    throw new MirCodegenError(
      `spirv codegen: unknown block '${id}'`, ctx.fn);
  }
  return out;
}

/** @param {number[]} words @param {any} ctx */
function fail(word, ctx, message) {
  throw new MirCodegenError(`spirv codegen: ${message}`, ctx.fn);
}

/** @param {number} storage @param {any} ctx */
function genericPointer(writer, storage) {
  return writer.ptr(STORAGE.Generic, storage);
}

/** @param {number[]} words @param {any} ctx @param {any} ins @param {number} result */
function emitLoad(words, ctx, ins, result) {
  const writer = ctx.writer;
  const ptr = valueId(ins.ptr, ctx);
  const type = ins.type;
  if (isAggregate(type)) {
    // Aggregate SSA values are addresses, exactly like the native backends.
    writer.emit(words, OP.OpCopyObject, [writer.u64(), result, ptr]);
    return;
  }
  const elem = storageType(type, writer);
  const p = writer.id();
  writer.emit(words, OP.OpConvertUToPtr,
    [genericPointer(writer, elem), p, ptr]);

  if (type.kind === 'i1') {
    const raw = writer.id();
    writer.emit(words, OP.OpLoad, [writer.u64(), raw, p]);
    writer.emit(words, OP.OpINotEqual,
      [writer.bool(), result, raw, writer.constU64(0)]);
    return;
  }
  if (isInt(type)) {
    const bits = intBits(type.kind);
    if (bits < 64) {
      const raw = writer.id();
      writer.emit(words, OP.OpLoad, [elem, raw, p]);
      writer.emit(words, isSignedInt(type) ? OP.OpSConvert : OP.OpUConvert,
        [writer.u64(), result, raw]);
      return;
    }
  }
  writer.emit(words, OP.OpLoad, [valueType(type, writer), result, p]);
}

/** @param {number[]} words @param {any} ctx @param {any} ins */
function emitStore(words, ctx, ins) {
  const writer = ctx.writer;
  const ptr = valueId(ins.ptr, ctx);
  const value = valueId(ins.value, ctx);
  const type = typeOfValue(ins.value, ctx);

  if (isAggregate(type)) {
    const size = Math.max(1, typeWidth(type));
    const arr = writer.arrayOf(size);
    const p = writer.ptr(STORAGE.Generic, arr);
    const dst = writer.id();
    const src = writer.id();
    writer.emit(words, OP.OpConvertUToPtr, [p, dst, ptr]);
    writer.emit(words, OP.OpConvertUToPtr, [p, src, value]);
    writer.emit(words, OP.OpCopyMemory, [dst, src]);
    return;
  }

  const elem = storageType(type, writer);
  const p = writer.id();
  writer.emit(words, OP.OpConvertUToPtr,
    [genericPointer(writer, elem), p, ptr]);
  let obj = value;
  if (type.kind === 'i1') {
    const tmp = writer.id();
    writer.emit(words, OP.OpSelect,
      [writer.u64(), tmp, value, writer.constU64(1), writer.constU64(0)]);
    obj = tmp;
  } else if (isInt(type) && intBits(type.kind) < 64) {
    const tmp = writer.id();
    writer.emit(words, OP.OpUConvert, [elem, tmp, value]);
    obj = tmp;
  }
  writer.emit(words, OP.OpStore, [p, obj]);
}

/** @param {number[]} words @param {any} ctx @param {any} ins @param {number} result */
function emitBinop(words, ctx, ins, result) {
  const writer = ctx.writer;
  const left = valueId(ins.left, ctx);
  const right = valueId(ins.right, ctx);
  const type = ins.type;

  if (type.kind === 'i1') {
    const map = {
      and: OP.OpLogicalAnd, or: OP.OpLogicalOr, xor: OP.OpLogicalNotEqual,
    };
    const op = map[ins.binop];
    if (!op) fail(words, ctx, `unsupported boolean binop '${ins.binop}'`);
    writer.emit(words, op, [writer.bool(), result, left, right]);
    return;
  }

  if (isFloat(type)) {
    const map = {
      add: OP.OpFAdd, sub: OP.OpFSub, mul: OP.OpFMul, fdiv: OP.OpFDiv,
      frem: OP.OpFRem,
    };
    const op = map[ins.binop];
    if (!op) fail(words, ctx, `unsupported float binop '${ins.binop}'`);
    writer.emit(words, op, [valueType(type, writer), result, left, right]);
    return;
  }

  const map = {
    add: OP.OpIAdd,
    sub: OP.OpISub,
    mul: OP.OpIMul,
    sdiv: OP.OpSDiv,
    udiv: OP.OpUDiv,
    srem: OP.OpSRem,
    urem: OP.OpUMod,
    shl: OP.OpShiftLeftLogical,
    ashr: OP.OpShiftRightArithmetic,
    lshr: OP.OpShiftRightLogical,
    and: OP.OpBitwiseAnd,
    or: OP.OpBitwiseOr,
    xor: OP.OpBitwiseXor,
  };
  const op = map[ins.binop];
  if (!op) fail(words, ctx, `unsupported integer binop '${ins.binop}'`);
  writer.emit(words, op, [writer.u64(), result, left, right]);
}

/** @param {number[]} words @param {any} ctx @param {any} ins @param {number} result */
function emitUnop(words, ctx, ins, result) {
  const writer = ctx.writer;
  const operand = valueId(ins.operand, ctx);
  if (ins.unop === 'neg') {
    writer.emit(words, isFloat(ins.type) ? OP.OpFNegate : OP.OpSNegate,
      [valueType(ins.type, writer), result, operand]);
    return;
  }
  if (ins.unop === 'not') {
    writer.emit(words, ins.type.kind === 'i1' ? OP.OpLogicalNot : OP.OpNot,
      [ins.type.kind === 'i1' ? writer.bool() : writer.u64(), result, operand]);
    return;
  }
  fail(words, ctx, `unsupported unop '${ins.unop}'`);
}

/** @param {number[]} words @param {any} ctx @param {any} ins @param {number} result */
function emitCompare(words, ctx, ins, result) {
  const writer = ctx.writer;
  const left = valueId(ins.left, ctx);
  const right = valueId(ins.right, ctx);
  const bool = writer.bool();
  if (ins.op === 'icmp') {
    const operand = typeOfValue(ins.left, ctx);
    if (operand.kind === 'i1') {
      if (ins.pred === 'eq') {
        writer.emit(words, OP.OpLogicalEqual,
          [bool, result, left, right]);
        return;
      }
      if (ins.pred === 'ne') {
        writer.emit(words, OP.OpLogicalNotEqual, [bool, result, left, right]);
        return;
      }
      fail(words, ctx, `unsupported boolean icmp predicate '${ins.pred}'`);
    }
    const map = {
      eq: OP.OpIEqual, ne: OP.OpINotEqual,
      slt: OP.OpSLessThan, sle: OP.OpSLessThanEqual,
      sgt: OP.OpSGreaterThan, sge: OP.OpSGreaterThanEqual,
      ult: OP.OpULessThan, ule: OP.OpULessThanEqual,
      ugt: OP.OpUGreaterThan, uge: OP.OpUGreaterThanEqual,
    };
    const op = map[ins.pred];
    if (!op) fail(words, ctx, `unsupported icmp predicate '${ins.pred}'`);
    writer.emit(words, op, [bool, result, left, right]);
    return;
  }
  const map = {
    oeq: OP.OpFOrdEqual, one: OP.OpFOrdNotEqual,
    olt: OP.OpFOrdLessThan, ole: OP.OpFOrdLessThanEqual,
    ogt: OP.OpFOrdGreaterThan, oge: OP.OpFOrdGreaterThanEqual,
    ord: OP.OpOrdered, uno: OP.OpUnordered,
  };
  const op = map[ins.pred];
  if (!op) fail(words, ctx, `unsupported fcmp predicate '${ins.pred}'`);
  writer.emit(words, op, [bool, result, left, right]);
}

/** @param {number[]} words @param {any} ctx @param {any} ins @param {number} result */
function emitCast(words, ctx, ins, result) {
  const writer = ctx.writer;
  const value = valueId(ins.value, ctx);
  const from = ins.from;
  const to = ins.to;
  const u64 = writer.u64();

  switch (ins.cast) {
    case 'bitcast': {
      const a = valueType(from, writer);
      const b = valueType(to, writer);
      if (a === b) {
        writer.emit(words, OP.OpCopyObject, [b, result, value]);
        return;
      }
      if (isFloat(from) && isFloat(to)) {
        fail(words, ctx, `bitcast between ${typeName(from)} and ${typeName(to)}`);
      }
      if (isFloat(from) && to.kind !== 'f32' && to.kind !== 'f64') {
        // f32 lives in the low 32 bits of the 64-bit integer slot.
        if (from.kind === 'f32') {
          const raw = writer.id();
          writer.emit(words, OP.OpBitcast, [writer.u32(), raw, value]);
          writer.emit(words, OP.OpUConvert, [u64, result, raw]);
        } else {
          writer.emit(words, OP.OpBitcast, [u64, result, value]);
        }
        return;
      }
      if (!isFloat(from) && isFloat(to)) {
        if (to.kind === 'f32') {
          const raw = writer.id();
          writer.emit(words, OP.OpUConvert, [writer.u32(), raw, value]);
          writer.emit(words, OP.OpBitcast, [writer.f32(), result, raw]);
        } else {
          writer.emit(words, OP.OpBitcast, [writer.f64(), result, value]);
        }
        return;
      }
      writer.emit(words, OP.OpCopyObject, [u64, result, value]);
      return;
    }
    case 'trunc': {
      if (to.kind === 'i1') {
        writer.emit(words, OP.OpINotEqual, [writer.bool(), result, value,
          writer.constU64(0)]);
        return;
      }
      const bits = intBits(to.kind);
      if (bits >= 64) {
        writer.emit(words, OP.OpCopyObject, [u64, result, value]);
        return;
      }
      const mask = (1n << BigInt(bits)) - 1n;
      writer.emit(words, OP.OpBitwiseAnd,
        [u64, result, value, writer.constU64(mask)]);
      return;
    }
    case 'zext': {
      if (from.kind === 'i1') {
        writer.emit(words, OP.OpSelect, [u64, result, value,
          writer.constU64(1), writer.constU64(0)]);
        return;
      }
      const bits = intBits(from.kind);
      if (bits >= 64) {
        writer.emit(words, OP.OpCopyObject, [u64, result, value]);
        return;
      }
      const mask = (1n << BigInt(bits)) - 1n;
      writer.emit(words, OP.OpBitwiseAnd,
        [u64, result, value, writer.constU64(mask)]);
      return;
    }
    case 'sext': {
      if (from.kind === 'i1') {
        writer.emit(words, OP.OpSelect, [u64, result, value,
          writer.constU64(0xffffffffffffffffn), writer.constU64(0)]);
        return;
      }
      const bits = intBits(from.kind);
      if (bits >= 64) {
        writer.emit(words, OP.OpCopyObject, [u64, result, value]);
        return;
      }
      const shift = 64 - bits;
      const shifted = writer.id();
      writer.emit(words, OP.OpShiftLeftLogical,
        [u64, shifted, value, writer.constU64(shift)]);
      writer.emit(words, OP.OpShiftRightArithmetic,
        [u64, result, shifted, writer.constU64(shift)]);
      return;
    }
    case 'ptrtoint': case 'inttoptr':
      writer.emit(words, OP.OpCopyObject, [u64, result, value]);
      return;
    case 'sitofp':
      writer.emit(words, OP.OpConvertSToF,
        [valueType(to, writer), result, value]);
      return;
    case 'uitofp':
      writer.emit(words, OP.OpConvertUToF,
        [valueType(to, writer), result, value]);
      return;
    case 'fptosi':
      writer.emit(words, OP.OpConvertFToS, [u64, result, value]);
      return;
    case 'fptoui':
      writer.emit(words, OP.OpConvertFToU, [u64, result, value]);
      return;
    case 'fpext':
      writer.emit(words, OP.OpFConvert, [writer.f64(), result, value]);
      return;
    case 'fptrunc':
      writer.emit(words, OP.OpFConvert, [writer.f32(), result, value]);
      return;
    default:
      fail(words, ctx, `unsupported cast '${ins.cast}'`);
  }
}

/** @param {number[]} words @param {any} ctx @param {any} ins @param {number} result */
function emitGep(words, ctx, ins, result) {
  const writer = ctx.writer;
  const base = valueId(ins.base, ctx);
  const index = valueId(ins.index, ctx);
  const stride = Math.max(1, typeWidth(ins.elemType));
  const u64 = writer.u64();
  if (stride === 1) {
    writer.emit(words, OP.OpIAdd, [u64, result, base, index]);
    return;
  }
  let offset;
  if ((stride & (stride - 1)) === 0) {
    let shift = 0;
    while ((1 << shift) < stride) shift++;
    offset = writer.id();
    writer.emit(words, OP.OpShiftLeftLogical,
      [u64, offset, index, writer.constU64(shift)]);
  } else {
    offset = writer.id();
    writer.emit(words, OP.OpIMul,
      [u64, offset, index, writer.constU64(stride)]);
  }
  writer.emit(words, OP.OpIAdd, [u64, result, base, offset]);
}

/** @param {number[]} words @param {any} ctx @param {any} ins */
function emitCall(words, ctx, ins) {
  const writer = ctx.writer;
  if (ins.calleeValue) {
    fail(words, ctx, 'indirect calls are not representable in SPIR-V');
  }
  const callee = String(ins.callee);
  const id = ctx.fnIds.get(callee);
  if (id === undefined) {
    fail(words, ctx, `call to unknown function '${callee}'`);
  }
  const args = (ins.args || []).map((a) => valueId(a, ctx));
  const declared = ctx.declares?.get(callee);
  if (declared?.varargs) {
    fail(words, ctx, `variadic call to '${callee}' is not representable in SPIR-V`);
  }
  const callId = (!isVoid(ins.retType) && ins.id)
    ? ctx.resultIds.get(ins.id) : writer.id();
  const ret = valueType(ins.retType, writer);
  const operands = [ret, callId, id, ...args];
  writer.emit(words, OP.OpFunctionCall, operands);
}

/** @param {number[]} words @param {any} ctx @param {any} b */
function emitTerminator(words, ctx, b) {
  const writer = ctx.writer;
  const term = b.term;
  if (!term) fail(words, ctx, `block '${b.label}' has no terminator`);
  switch (term.op) {
    case 'br':
      writer.emit(words, OP.OpBranch, [blockId(term.target, ctx)]);
      return;
    case 'condbr': {
      const condType = typeOfValue(term.cond, ctx);
      let cond = valueId(term.cond, ctx);
      if (condType.kind !== 'i1') {
        const bool = writer.bool();
        const tmp = writer.id();
        writer.emit(words, OP.OpINotEqual,
          [bool, tmp, cond, writer.constU64(0)]);
        cond = tmp;
      }
      writer.emit(words, OP.OpBranchConditional,
        [cond, blockId(term.then, ctx), blockId(term.else, ctx)]);
      return;
    }
    case 'ret':
      if (!term.value || isVoid(ctx.fn.retType)) {
        writer.emit(words, OP.OpReturn, []);
      } else {
        writer.emit(words, OP.OpReturnValue, [valueId(term.value, ctx)]);
      }
      return;
    case 'unreachable':
      writer.emit(words, OP.OpUnreachable, []);
      return;
    default:
      fail(words, ctx, `unknown terminator '${term.op}'`);
  }
}

/** @param {number[]} words @param {any} ctx @param {any} ins */
function emitInstruction(words, ctx, ins) {
  const writer = ctx.writer;
  const result = ins.id ? ctx.resultIds.get(ins.id) : undefined;
  switch (ins.op) {
    case 'const':
      // Constants live in the module's constant pool; no function instruction.
      return;
    case 'alloca':
      // Hoisted to the entry block by emitBody.
      return;
    case 'phi':
      // Emitted before the other instructions in emitBody.
      return;
    case 'addr': {
      const g = ctx.globals.get(ins.global);
      if (!g) {
        fail(words, ctx, `global '${ins.global}' has no storage in this module`);
      }
      writer.emit(words, OP.OpConvertPtrToU,
        [writer.u64(), result, g.id]);
      return;
    }
    case 'funcaddr':
      fail(words, ctx, 'function addresses are not representable in SPIR-V');
      return;
    case 'load':
      emitLoad(words, ctx, ins, result);
      return;
    case 'store':
      emitStore(words, ctx, ins);
      return;
    case 'binop':
      emitBinop(words, ctx, ins, result);
      return;
    case 'unop':
      emitUnop(words, ctx, ins, result);
      return;
    case 'icmp': case 'fcmp':
      emitCompare(words, ctx, ins, result);
      return;
    case 'cast':
      emitCast(words, ctx, ins, result);
      return;
    case 'gep':
      emitGep(words, ctx, ins, result);
      return;
    case 'call':
      emitCall(words, ctx, ins);
      return;
    case 'select': {
      const cond = valueId(ins.cond, ctx);
      writer.emit(words, OP.OpSelect, [valueType(ins.type, writer), result,
        cond, valueId(ins.left, ctx), valueId(ins.right, ctx)]);
      return;
    }
    default:
      fail(words, ctx, `unhandled instruction '${ins.op}'`);
  }
}

/** @param {any} ctx @param {Map<string, any>} declares */
function emitBody(ctx, declares) {
  const { fn, writer } = ctx;
  ctx.declares = declares;
  const words = [];
  const entry = fn.blocks.find((b) => b.label === fn.entry) || fn.blocks[0];
  if (!entry) fail(words, ctx, 'function has no blocks');

  /** @type {any[]} */
  const allocas = [];
  for (const b of fn.blocks) {
    for (const ins of b.instrs) {
      if (ins.op === 'alloca') allocas.push(ins);
    }
  }

  // OpVariable (Function storage) must be the first instructions of the first
  // block, so every slot is hoisted to the entry block. The entry block is
  // emitted first even if the MIR block list orders it differently.
  writer.emit(words, OP.OpLabel, [blockId(entry.label, ctx)]);
  const varIds = new Map();
  for (const ins of allocas) {
    const elem = storageType(ins.type, writer);
    const id = writer.id();
    varIds.set(ins.id, id);
    writer.emit(words, OP.OpVariable,
      [writer.ptr(STORAGE.Function, elem), id, STORAGE.Function]);
  }
  for (const ins of allocas) {
    const result = ctx.resultIds.get(ins.id);
    writer.emit(words, OP.OpConvertPtrToU,
      [writer.u64(), result, varIds.get(ins.id)]);
  }

  const emitBlock = (b) => {
    // OpPhi must precede every other non-variable instruction in a block.
    for (const ins of b.instrs) {
      if (ins.op !== 'phi') continue;
      const result = ctx.resultIds.get(ins.id);
      const operands = [valueType(ins.type, writer), result];
      for (const inc of ins.incoming || []) {
        operands.push(valueId(inc.value, ctx), blockId(inc.block, ctx));
      }
      writer.emit(words, OP.OpPhi, operands);
    }
    for (const ins of b.instrs) {
      if (ins.op === 'phi') continue;
      emitInstruction(words, ctx, ins);
    }
    emitTerminator(words, ctx, b);
  };

  emitBlock(entry);
  for (const b of fn.blocks) {
    if (b === entry) continue;
    writer.emit(words, OP.OpLabel, [blockId(b.label, ctx)]);
    emitBlock(b);
  }
  return words;
}

/** @param {any} fn @param {any} writer @param {Map<string, any>} fnIds @param {Map<string, any>} globals @param {Map<string, any>} declares */
function emitDefinedFunction(fn, writer, fnIds, globals, declares) {
  const ctx = makeContext(fn, writer, fnIds, globals);
  const ret = valueType(fn.retType, writer);
  const params = (fn.params || []).map((p) => valueType(p.type, writer));
  const fty = writer.fn(ret, params);
  const fnId = fnIds.get(fn.name);
  writer.name(fnId, fn.name);
  writer.emit(writer.functions, OP.OpFunction, [ret, fnId, 0, fty]);
  for (const p of fn.params || []) {
    writer.emit(writer.functions, OP.OpFunctionParameter,
      [valueType(p.type, writer), ctx.resultIds.get(p.id)]);
  }
  const body = emitBody(ctx, declares);
  writer.functions.push(...body);
  writer.emit(writer.functions, OP.OpFunctionEnd, []);
}

/** @param {any} writer @param {any} d @param {number} id */
function emitImport(writer, d, id) {
  const ret = valueType(d.retType, writer);
  const params = (d.params || []).map((p) => valueType(p, writer));
  const fty = writer.fn(ret, params);
  writer.name(id, d.name);
  writer.decorateLinkage(id, d.name, 'Import');
  writer.emit(writer.functions, OP.OpFunction, [ret, id, 0, fty]);
  for (const t of params) {
    writer.emit(writer.functions, OP.OpFunctionParameter, [t, writer.id()]);
  }
  writer.emit(writer.functions, OP.OpFunctionEnd, []);
}

/**
 * Compile one lowered MIR module into a SPIR-V binary module.
 * @param {any} module verified MIR module
 * @param {{entryName?: string}} [opts]
 */
export function generateSPIRV(module, opts = {}) {
  const entry = findEntry(module, opts.entryName);
  if ((entry.params || []).length) {
    throw new MirCodegenError(
      `spirv codegen: kernel entry '${entry.name}' cannot take parameters`);
  }
  const writer = new ModuleWriter();
  const functions = module.functions || [];
  const declares = new Map((module.declares || []).map((d) => [d.name, d]));

  const globals = new Map();
  for (const g of module.globals || []) {
    globals.set(g.name, emitGlobal(writer, g));
  }

  // Only declarations that are actually called need to enter the module;
  // unused runtime declarations (including variadic ones) would otherwise
  // force an ABI form SPIR-V cannot express.
  const defined = new Set(functions.map((f) => f.name));
  const called = new Set();
  for (const fn of functions) {
    for (const b of fn.blocks) {
      for (const ins of b.instrs) {
        if (ins.op === 'call' && !ins.calleeValue) called.add(String(ins.callee));
      }
    }
  }
  const imports = [...called].filter((name) => !defined.has(name));
  for (const name of imports) {
    if (!declares.has(name)) {
      throw new MirCodegenError(
        `spirv codegen: call to undeclared function '${name}'`);
    }
  }

  const fnIds = new Map();
  for (const fn of functions) fnIds.set(fn.name, writer.id());
  for (const name of imports) fnIds.set(name, writer.id());

  for (const name of imports) {
    emitImport(writer, declares.get(name), fnIds.get(name));
  }
  for (const fn of functions) {
    emitDefinedFunction(fn, writer, fnIds, globals, declares);
  }

  // Void kernel wrapper: SPIR-V entry points return void.
  const wrapper = writer.id();
  const voidTy = writer.void();
  const voidFn = writer.fn(voidTy, []);
  writer.name(wrapper, entry.name);
  writer.emit(writer.functions, OP.OpFunction, [voidTy, wrapper, 0, voidFn]);
  writer.emit(writer.functions, OP.OpLabel, [writer.id()]);
  const entryRet = valueType(entry.retType, writer);
  const call = writer.id();
  writer.emit(writer.functions, OP.OpFunctionCall,
    [entryRet, call, fnIds.get(entry.name)]);
  writer.emit(writer.functions, OP.OpReturn, []);
  writer.emit(writer.functions, OP.OpFunctionEnd, []);

  // Entry-point interface: every module-scope variable reachable from entry.
  const reachable = reachableFunctions(entry, functions);
  const used = referencedGlobals(reachable);
  const interfaceIds = [];
  for (const g of module.globals || []) {
    if (used.has(g.name)) interfaceIds.push(globals.get(g.name).id);
  }
  writer.emit(writer.entryPoints, OP.OpEntryPoint,
    [EXECUTION_KERNEL, wrapper, ...stringWords(entry.name), ...interfaceIds]);

  writer.cap(OP.OpCapability, [CAP.Addresses]);
  writer.cap(OP.OpCapability, [CAP.Kernel]);
  writer.cap(OP.OpCapability, [CAP.Int64]);
  writer.cap(OP.OpCapability, [CAP.Int8]);
  writer.cap(OP.OpCapability, [CAP.GenericPointer]);
  if (writer.needsFloat64) writer.cap(OP.OpCapability, [CAP.Float64]);
  if (writer.needsLinkage) writer.cap(OP.OpCapability, [CAP.Linkage]);

  writer.emit(writer.memoryModel, OP.OpMemoryModel,
    [ADDRESSING_PHYSICAL64, MEMORY_OPENCL]);

  const bound = writer.nextId;
  // SPIR-V 1.4 relaxes the pre-1.4 Kernel entry-point interface rule, which
  // only allowed Input/Output variables in the interface. OpenCL kernels use
  // CrossWorkgroup globals, so 1.4 is the oldest version that validates here.
  const words = [0x07230203, 0x00010400, 0, bound, 0];
  words.push(...writer.capabilities);
  words.push(...writer.extensions);
  words.push(...writer.memoryModel);
  words.push(...writer.entryPoints);
  words.push(...writer.debug);
  words.push(...writer.annotations);
  words.push(...writer.constants);
  words.push(...writer.globals);
  words.push(...writer.functions);

  return {
    spv: new Uint8Array(new Uint32Array(words).buffer),
    module,
    entryName: entry.name,
    functions: functions.map((f) => f.name),
    strings: (module.globals || []).filter((g) => g.kind === 'bytes').length,
  };
}
