/**
 * Minimal WebAssembly binary encoder.
 *
 * Everything here is plain Node: growable byte arrays, LEB128, and the subset
 * of instruction encodings the wasm backend emits. No external assembler and
 * no text/WAT round trip.
 */

/** WebAssembly value types. */
export const V = Object.freeze({
  i32: 0x7f,
  i64: 0x7e,
  f32: 0x7d,
  f64: 0x7c,
  funcref: 0x70,
  void: 0x40,
  /** @param {string} name */
  byte(name) {
    const b = V[name];
    if (typeof b !== 'number') throw new Error(`wasm: unknown value type '${name}'`);
    return b;
  },
});

/** Section ids. */
export const SECTION = Object.freeze({
  type: 1,
  import: 2,
  func: 3,
  table: 4,
  memory: 5,
  global: 6,
  export: 7,
  start: 8,
  element: 9,
  code: 10,
  data: 11,
});

/** A growable byte writer with the LEB128 and string helpers we need. */
export class ByteWriter {
  constructor() {
    /** @type {number[]} */
    this.bytes = [];
  }

  /** @param {number} b */
  u8(b) {
    this.bytes.push(b & 0xff);
    return this;
  }

  /** @param {number} n */
  u32(n) {
    let v = n >>> 0;
    do {
      let b = v & 0x7f;
      v >>>= 7;
      if (v) b |= 0x80;
      this.bytes.push(b);
    } while (v);
    return this;
  }

  /** @param {number} n */
  s32(n) {
    let v = n | 0;
    let more = true;
    while (more) {
      let b = v & 0x7f;
      v >>= 7;
      more = !((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0));
      if (more) b |= 0x80;
      this.bytes.push(b);
    }
    return this;
  }

  /** @param {bigint|number} n */
  s64(n) {
    let v = typeof n === 'bigint' ? n : BigInt(n);
    let more = true;
    while (more) {
      let b = Number(v & 0x7fn);
      v >>= 7n;
      more = !((v === 0n && (b & 0x40) === 0) ||
        (v === -1n && (b & 0x40) !== 0));
      if (more) b |= 0x80;
      this.bytes.push(b);
    }
    return this;
  }

  /** @param {number} n */
  f64(n) {
    const buf = Buffer.allocUnsafe(8);
    buf.writeDoubleLE(Number(n), 0);
    for (const b of buf) this.bytes.push(b);
    return this;
  }

  /** @param {string} s */
  str(s) {
    const buf = Buffer.from(String(s), 'utf8');
    this.u32(buf.length);
    for (const b of buf) this.bytes.push(b);
    return this;
  }

  /** @param {Uint8Array|number[]} buf */
  raw(buf) {
    for (const b of buf) this.bytes.push(b & 0xff);
    return this;
  }

  /** Encode a length-prefixed vector with `fn` for the elements. */
  vec(items, fn) {
    this.u32(items.length);
    for (let i = 0; i < items.length; i++) fn(this, items[i], i);
    return this;
  }

  length() {
    return this.bytes.length;
  }

  toBuffer() {
    return Buffer.from(this.bytes);
  }
}

/** Wrap `payload` in one section. */
export function section(id, payload) {
  const w = new ByteWriter();
  w.u8(id);
  w.u32(payload.length);
  w.raw(payload);
  return w.toBuffer();
}

/** Encode a block/function type: params and results as value-type names. */
export function functype(params, results) {
  const w = new ByteWriter();
  w.u8(0x60);
  w.u32(params.length);
  for (const p of params) w.u8(V.byte(p));
  w.u32(results.length);
  for (const r of results) w.u8(V.byte(r));
  return w.toBuffer();
}

/** Encode a limits structure. `max` is optional. */
export function limits(min, max) {
  const w = new ByteWriter();
  if (max === undefined || max === null) {
    w.u8(0x00).u32(min);
  } else {
    w.u8(0x01).u32(min).u32(max);
  }
  return w.toBuffer();
}

/** Encode a constant expression. */
export function constExpr(type, value) {
  const w = new ByteWriter();
  switch (type) {
    case 'i32': w.u8(0x41).s32(Number(value)); break;
    case 'i64': w.u8(0x42).s64(value); break;
    case 'f64': w.u8(0x44).f64(Number(value)); break;
    default: throw new Error(`wasm: unsupported constant type '${type}'`);
  }
  w.u8(0x0b);
  return w.toBuffer();
}

/**
 * Instruction writer for one function body.
 *
 * Locals are allocated on demand; `local(type)` returns the absolute local
 * index (parameters occupy the first indices and are supplied by the caller).
 */
export class Code {
  /** @param {number} [paramCount] */
  constructor(paramCount = 0) {
    this.paramCount = paramCount;
    /** @type {string[]} */
    this.locals = [];
    this.w = new ByteWriter();
  }

  /** Allocate a local and return its index. @param {string} type */
  local(type) {
    V.byte(type);
    this.locals.push(type);
    return this.paramCount + this.locals.length - 1;
  }

  /** Absolute index of a parameter. @param {number} i */
  param(i) {
    return i;
  }

  // ------------------------------------------------------------- constants
  i32Const(n) { this.w.u8(0x41).s32(Number(n)); return this; }
  i64Const(n) { this.w.u8(0x42).s64(n); return this; }
  f64Const(n) { this.w.u8(0x44).f64(Number(n)); return this; }

  // ---------------------------------------------------------------- locals
  localGet(i) { this.w.u8(0x20).u32(i); return this; }
  localSet(i) { this.w.u8(0x21).u32(i); return this; }
  localTee(i) { this.w.u8(0x22).u32(i); return this; }
  globalGet(i) { this.w.u8(0x23).u32(i); return this; }
  globalSet(i) { this.w.u8(0x24).u32(i); return this; }

  // ------------------------------------------------------------- loads/stores
  /** @param {number} op @param {number} alignLog2 @param {number} offset */
  mem(op, alignLog2, offset) {
    this.w.u8(op).u32(alignLog2).u32(offset || 0);
    return this;
  }

  i32Load(offset = 0, align = 2) { return this.mem(0x28, align, offset); }
  i64Load(offset = 0, align = 3) { return this.mem(0x29, align, offset); }
  f64Load(offset = 0, align = 3) { return this.mem(0x2b, align, offset); }
  i32Load8S(offset = 0) { return this.mem(0x2c, 0, offset); }
  i32Load8U(offset = 0) { return this.mem(0x2d, 0, offset); }
  i32Load16S(offset = 0) { return this.mem(0x2e, 1, offset); }
  i32Load16U(offset = 0) { return this.mem(0x2f, 1, offset); }
  i64Load8S(offset = 0) { return this.mem(0x30, 0, offset); }
  i64Load8U(offset = 0) { return this.mem(0x31, 0, offset); }
  i64Load16S(offset = 0) { return this.mem(0x32, 1, offset); }
  i64Load16U(offset = 0) { return this.mem(0x33, 1, offset); }
  i64Load32S(offset = 0) { return this.mem(0x34, 2, offset); }
  i64Load32U(offset = 0) { return this.mem(0x35, 2, offset); }

  i32Store(offset = 0, align = 2) { return this.mem(0x36, align, offset); }
  i64Store(offset = 0, align = 3) { return this.mem(0x37, align, offset); }
  f64Store(offset = 0, align = 3) { return this.mem(0x39, align, offset); }
  i32Store8(offset = 0) { return this.mem(0x3a, 0, offset); }
  i32Store16(offset = 0) { return this.mem(0x3b, 1, offset); }
  i64Store8(offset = 0) { return this.mem(0x3c, 0, offset); }
  i64Store16(offset = 0) { return this.mem(0x3d, 1, offset); }
  i64Store32(offset = 0) { return this.mem(0x3e, 2, offset); }

  memoryCopy() { this.w.u8(0xfc).u32(0x0a).u8(0x00).u8(0x00); return this; }
  memoryFill() { this.w.u8(0xfc).u32(0x0b).u8(0x00); return this; }

  // -------------------------------------------------------------- control
  block(type = null) { this.w.u8(0x02).u8(type ? V.byte(type) : V.void); return this; }
  loop(type = null) { this.w.u8(0x03).u8(type ? V.byte(type) : V.void); return this; }
  ifOp(type = null) { this.w.u8(0x04).u8(type ? V.byte(type) : V.void); return this; }
  elseOp() { this.w.u8(0x05); return this; }
  endOp() { this.w.u8(0x0b); return this; }
  br(depth) { this.w.u8(0x0c).u32(depth); return this; }
  brIf(depth) { this.w.u8(0x0d).u32(depth); return this; }
  /** @param {number[]} depths @param {number} def */
  brTable(depths, def) {
    this.w.u8(0x0e).u32(depths.length);
    for (const d of depths) this.w.u32(d);
    this.w.u32(def);
    return this;
  }
  returnOp() { this.w.u8(0x0f); return this; }
  call(idx) { this.w.u8(0x10).u32(idx); return this; }
  /** @param {number} typeIdx @param {number} [tableIdx] */
  callIndirect(typeIdx, tableIdx = 0) {
    this.w.u8(0x11).u32(typeIdx).u32(tableIdx);
    return this;
  }
  drop() { this.w.u8(0x1a); return this; }
  select() { this.w.u8(0x1b); return this; }
  unreachable() { this.w.u8(0x00); return this; }
  nop() { this.w.u8(0x01); return this; }

  // ------------------------------------------------------------ conversions
  i32WrapI64() { this.w.u8(0xa7); return this; }
  i32TruncF64S() { this.w.u8(0xaa); return this; }
  i32TruncF64U() { this.w.u8(0xab); return this; }
  i64ExtendI32S() { this.w.u8(0xac); return this; }
  i64ExtendI32U() { this.w.u8(0xad); return this; }
  i64TruncF64S() { this.w.u8(0xb0); return this; }
  i64TruncF64U() { this.w.u8(0xb1); return this; }
  f64ConvertI32S() { this.w.u8(0xb7); return this; }
  f64ConvertI32U() { this.w.u8(0xb8); return this; }
  f64ConvertI64S() { this.w.u8(0xb9); return this; }
  f64ConvertI64U() { this.w.u8(0xba); return this; }
  i64ReinterpretF64() { this.w.u8(0xbd); return this; }
  f64ReinterpretI64() { this.w.u8(0xbf); return this; }
  i64Extend8S() { this.w.u8(0xc2); return this; }
  i64Extend16S() { this.w.u8(0xc3); return this; }
  i64Extend32S() { this.w.u8(0xc4); return this; }

  // ------------------------------------------------------------ arithmetic
  /**
   * Emit one of the common binary operators.
   * @param {string} op
   */
  bin(op) {
    const i64 = {
      add: 0x7c, sub: 0x7d, mul: 0x7e, div_s: 0x7f, div_u: 0x80,
      rem_s: 0x81, rem_u: 0x82, and: 0x83, or: 0x84, xor: 0x85,
      shl: 0x86, shr_s: 0x87, shr_u: 0x88,
    };
    const f64 = {
      add: 0xa0, sub: 0xa1, mul: 0xa2, div: 0xa3,
    };
    if (op.startsWith('f64.')) {
      const b = f64[op.slice(4)];
      if (b === undefined) throw new Error(`wasm: unknown f64 op '${op}'`);
      this.w.u8(b);
      return this;
    }
    const key = op.startsWith('i64.') ? op.slice(4) : op;
    const b = i64[key];
    if (b === undefined) throw new Error(`wasm: unknown i64 op '${op}'`);
    this.w.u8(b);
    return this;
  }

  /** @param {string} op */
  cmp(op) {
    const i64 = {
      eq: 0x51, ne: 0x52, lt_s: 0x53, lt_u: 0x54, gt_s: 0x55, gt_u: 0x56,
      le_s: 0x57, le_u: 0x58, ge_s: 0x59, ge_u: 0x5a,
    };
    const f64 = {
      eq: 0x61, ne: 0x62, lt: 0x63, gt: 0x64, le: 0x65, ge: 0x66,
    };
    if (op.startsWith('f64.')) {
      const b = f64[op.slice(4)];
      if (b === undefined) throw new Error(`wasm: unknown f64 compare '${op}'`);
      this.w.u8(b);
      return this;
    }
    const key = op.startsWith('i64.') ? op.slice(4) : op;
    const b = i64[key];
    if (b === undefined) throw new Error(`wasm: unknown i64 compare '${op}'`);
    this.w.u8(b);
    return this;
  }

  i64Eqz() { this.w.u8(0x50); return this; }
  i32Eqz() { this.w.u8(0x45); return this; }
  i32Add() { this.w.u8(0x6a); return this; }
  i32Sub() { this.w.u8(0x6b); return this; }
  i32Mul() { this.w.u8(0x6c); return this; }
  i32And() { this.w.u8(0x71); return this; }
  i32Or() { this.w.u8(0x72); return this; }
  i32Xor() { this.w.u8(0x73); return this; }
  i32Shl() { this.w.u8(0x74); return this; }
  i32ShrS() { this.w.u8(0x75); return this; }
  i32ShrU() { this.w.u8(0x76); return this; }
  i32Eq() { this.w.u8(0x46); return this; }
  i32Ne() { this.w.u8(0x47); return this; }
  i32LtS() { this.w.u8(0x48); return this; }
  i32LtU() { this.w.u8(0x49); return this; }
  i32GtS() { this.w.u8(0x4a); return this; }
  i32GtU() { this.w.u8(0x4b); return this; }
  i32LeS() { this.w.u8(0x4c); return this; }
  i32LeU() { this.w.u8(0x4d); return this; }
  i32GeS() { this.w.u8(0x4e); return this; }
  i32GeU() { this.w.u8(0x4f); return this; }
  i64Neg() {
    // 0 - x, leaving the operand order to the caller.
    this.w.u8(0x7d);
    return this;
  }
  f64Neg() { this.w.u8(0x9a); return this; }
  f64Abs() { this.w.u8(0x99); return this; }

  // -------------------------------------------------------------- results
  /**
   * Finish the function body. `locals` is mutable, so callers can allocate
   * locals while emitting and only then serialize the header.
   */
  build() {
    const w = new ByteWriter();
    // Group consecutive equal local types.
    const runs = [];
    for (const t of this.locals) {
      const last = runs[runs.length - 1];
      if (last && last.type === t) last.count++;
      else runs.push({ type: t, count: 1 });
    }
    w.u32(runs.length);
    for (const r of runs) w.u32(r.count).u8(V.byte(r.type));
    w.raw(this.w.bytes);
    return w.toBuffer();
  }
}
