/**
 * RISC-V (RV64GC subset) instruction encoder and two-pass assembler.
 *
 * The shared code generators were written against an AArch64-shaped encoder
 * vocabulary (`addImm`, `stpPre`, `bcond`, ...). This module implements that
 * same vocabulary with RISC-V instructions so `lib/mir/codegen.js` and the
 * runtime can be reused unchanged, while the actual encoding stays native.
 *
 * Register model: AArch64 x-register numbers are mapped onto RV64 physical
 * registers. Logical 28 maps to `zero` (the source back end uses it as a
 * "no exception" flag), logical 31 to `sp`, logical 30 to `ra` and logical 29
 * to `s0`. Logical 8 is mapped to `a7` because the freestanding runtime loads
 * Linux syscall numbers into it. Physical `gp` (x3) is reserved as assembler
 * scratch for large immediates and out-of-range addresses.
 *
 * The assembler is word addressed (one 32-bit instruction per slot), matching
 * the AArch64 backend. Compressed instructions are not emitted.
 */

/** AArch64-style condition codes. */
export const COND = Object.freeze({
  EQ: 0x0, NE: 0x1, CS: 0x2, CC: 0x3,
  MI: 0x4, PL: 0x5, VS: 0x6, VC: 0x7,
  HI: 0x8, LS: 0x9, GE: 0xa, LT: 0xb,
  GT: 0xc, LE: 0xd, AL: 0xe, NV: 0xf,
});

const u32 = (x) => x >>> 0;

/** RISC-V physical register numbers used by the compatibility mapping. */
export const X = Object.freeze({
  zero: 0, ra: 1, sp: 2, gp: 3, tp: 4,
  t0: 5, t1: 6, t2: 7, s0: 8, s1: 9,
  a0: 10, a1: 11, a2: 12, a3: 13, a4: 14, a5: 15, a6: 16, a7: 17,
  s2: 18, s3: 19, s4: 20, s5: 21, s6: 22, s7: 23, s8: 24,
  s9: 25, s10: 26, s11: 27, t3: 28, t4: 29, t5: 30, t6: 31,
});

/**
 * Logical register 17 is reserved as the assembler scratch (physical gp) and
 * logical 28 as the architectural zero register. Neither is used by the
 * shared code generators or the freestanding runtime.
 */
const SCRATCH = 17;
const ZERO = 28;
/** Floating-point scratch used to materialise comparisons. */
const FSCRATCH = 31;

/**
 * Logical (AArch64 xN) -> physical RV64 register.
 * Logical registers the current code generators never use are aliased to zero;
 * this keeps the mapping total without stealing a physical register from the
 * live set.
 * @type {number[]}
 */
export const LOGICAL = Object.freeze([
  X.a0, X.a1, X.a2, X.a3, X.a4, X.a5, X.a6, X.t3,
  X.a7, X.t0, X.t1, X.t2, X.s2, X.s3, X.s4, X.s5,
  X.s6, X.gp, X.zero, X.s7, X.zero, X.zero, X.zero, X.zero,
  X.zero, X.zero, X.zero, X.s8, X.zero, X.s0, X.ra, X.sp,
]);

/** @param {number} reg logical register number @returns {number} */
export const preg = (reg) => LOGICAL[reg & 31];

// --- instruction formats ----------------------------------------------------

const rType = (opcode, funct3, funct7, rd, rs1, rs2) =>
  u32(((funct7 & 0x7f) << 25) | ((rs2 & 31) << 20) | ((rs1 & 31) << 15) |
    ((funct3 & 7) << 12) | ((rd & 31) << 7) | (opcode & 0x7f));

const iType = (opcode, funct3, rd, rs1, imm) =>
  u32(((imm & 0xfff) << 20) | ((rs1 & 31) << 15) | ((funct3 & 7) << 12) |
    ((rd & 31) << 7) | (opcode & 0x7f));

const sType = (opcode, funct3, rs1, rs2, imm) => u32(
  (((imm >> 5) & 0x7f) << 25) | ((rs2 & 31) << 20) | ((rs1 & 31) << 15) |
  ((funct3 & 7) << 12) | ((imm & 0x1f) << 7) | (opcode & 0x7f));

const bTypeRaw = (opcode, funct3, rs1, rs2, imm) => u32(
  (((imm >> 12) & 1) << 31) | (((imm >> 5) & 0x3f) << 25) |
  ((rs2 & 31) << 20) | ((rs1 & 31) << 15) | ((funct3 & 7) << 12) |
  (((imm >> 1) & 0xf) << 8) | (((imm >> 11) & 1) << 7) | (opcode & 0x7f));

const bType = (opcode, funct3, rs1, rs2, imm) =>
  bTypeRaw(opcode, funct3, preg(rs1), preg(rs2), imm);

const uType = (opcode, rd, imm20) =>
  u32(((imm20 & 0xfffff) << 12) | ((rd & 31) << 7) | (opcode & 0x7f));

const jTypeRaw = (opcode, rd, imm) => u32(
  (((imm >> 20) & 1) << 31) | (((imm >> 1) & 0x3ff) << 21) |
  (((imm >> 11) & 1) << 20) | (((imm >> 12) & 0xff) << 12) |
  ((rd & 31) << 7) | (opcode & 0x7f));

const jType = (opcode, rd, imm) => jTypeRaw(opcode, preg(rd), imm);

// --- native constructors ----------------------------------------------------

export const add = (rd, rs1, rs2) => rType(0x33, 0, 0x00, preg(rd), preg(rs1), preg(rs2));
export const sub = (rd, rs1, rs2) => rType(0x33, 0, 0x20, preg(rd), preg(rs1), preg(rs2));
export const sll = (rd, rs1, rs2) => rType(0x33, 1, 0x00, preg(rd), preg(rs1), preg(rs2));
export const slt = (rd, rs1, rs2) => rType(0x33, 2, 0x00, preg(rd), preg(rs1), preg(rs2));
export const sltu = (rd, rs1, rs2) => rType(0x33, 3, 0x00, preg(rd), preg(rs1), preg(rs2));
export const xor = (rd, rs1, rs2) => rType(0x33, 4, 0x00, preg(rd), preg(rs1), preg(rs2));
export const srl = (rd, rs1, rs2) => rType(0x33, 5, 0x00, preg(rd), preg(rs1), preg(rs2));
export const sra = (rd, rs1, rs2) => rType(0x33, 5, 0x20, preg(rd), preg(rs1), preg(rs2));
export const or = (rd, rs1, rs2) => rType(0x33, 6, 0x00, preg(rd), preg(rs1), preg(rs2));
export const and = (rd, rs1, rs2) => rType(0x33, 7, 0x00, preg(rd), preg(rs1), preg(rs2));

export const mul = (rd, rs1, rs2) => rType(0x33, 0, 0x01, preg(rd), preg(rs1), preg(rs2));
export const div = (rd, rs1, rs2) => rType(0x33, 4, 0x01, preg(rd), preg(rs1), preg(rs2));
export const divu = (rd, rs1, rs2) => rType(0x33, 5, 0x01, preg(rd), preg(rs1), preg(rs2));
export const rem = (rd, rs1, rs2) => rType(0x33, 6, 0x01, preg(rd), preg(rs1), preg(rs2));
export const remu = (rd, rs1, rs2) => rType(0x33, 7, 0x01, preg(rd), preg(rs1), preg(rs2));

export const addw = (rd, rs1, rs2) => rType(0x3b, 0, 0x00, preg(rd), preg(rs1), preg(rs2));
export const subw = (rd, rs1, rs2) => rType(0x3b, 0, 0x20, preg(rd), preg(rs1), preg(rs2));
export const sllw = (rd, rs1, rs2) => rType(0x3b, 1, 0x00, preg(rd), preg(rs1), preg(rs2));
export const srlw = (rd, rs1, rs2) => rType(0x3b, 5, 0x00, preg(rd), preg(rs1), preg(rs2));
export const sraw = (rd, rs1, rs2) => rType(0x3b, 5, 0x20, preg(rd), preg(rs1), preg(rs2));
export const mulw = (rd, rs1, rs2) => rType(0x3b, 0, 0x01, preg(rd), preg(rs1), preg(rs2));
export const divw = (rd, rs1, rs2) => rType(0x3b, 4, 0x01, preg(rd), preg(rs1), preg(rs2));
export const divuw = (rd, rs1, rs2) => rType(0x3b, 5, 0x01, preg(rd), preg(rs1), preg(rs2));

/** ADDI rd, rs1, imm (12-bit signed). */
export const addi = (rd, rs1, imm) => iType(0x13, 0, preg(rd), preg(rs1), imm);
/** SLLI rd, rs1, shamt (RV64: 6-bit shamt). */
export const slli = (rd, rs1, shamt) => iType(0x13, 1, preg(rd), preg(rs1), shamt & 63);
/** SRLI rd, rs1, shamt. */
export const srli = (rd, rs1, shamt) => iType(0x13, 5, preg(rd), preg(rs1), shamt & 63);
/** SRAI rd, rs1, shamt. */
export const srai = (rd, rs1, shamt) => iType(0x13, 5, preg(rd), preg(rs1), 0x400 | (shamt & 63));
export const slliw = (rd, rs1, shamt) => iType(0x1b, 1, preg(rd), preg(rs1), shamt & 31);
export const srliw = (rd, rs1, shamt) => iType(0x1b, 5, preg(rd), preg(rs1), shamt & 31);
export const sraiw = (rd, rs1, shamt) => iType(0x1b, 5, preg(rd), preg(rs1), 0x400 | (shamt & 31));
export const addiw = (rd, rs1, imm) => iType(0x1b, 0, preg(rd), preg(rs1), imm);

export const lb = (rd, rs1, off) => iType(0x03, 0, preg(rd), preg(rs1), off);
export const lh = (rd, rs1, off) => iType(0x03, 1, preg(rd), preg(rs1), off);
export const lw = (rd, rs1, off) => iType(0x03, 2, preg(rd), preg(rs1), off);
export const ld = (rd, rs1, off) => iType(0x03, 3, preg(rd), preg(rs1), off);
export const lbu = (rd, rs1, off) => iType(0x03, 4, preg(rd), preg(rs1), off);
export const lhu = (rd, rs1, off) => iType(0x03, 5, preg(rd), preg(rs1), off);
export const lwu = (rd, rs1, off) => iType(0x03, 6, preg(rd), preg(rs1), off);
// In AArch64 encodings register 31 reads as SP or XZR depending on the
// instruction; for stores it is XZR. The runtime relies on `strb(31, ...)` to
// write a NUL byte, so map a store source of 31 to the physical zero register.
const storeReg = (reg) => (reg === 31 ? X.zero : preg(reg));
export const sb = (rs2, rs1, off) => sType(0x23, 0, preg(rs1), storeReg(rs2), off);
export const sh = (rs2, rs1, off) => sType(0x23, 1, preg(rs1), storeReg(rs2), off);
export const sw = (rs2, rs1, off) => sType(0x23, 2, preg(rs1), storeReg(rs2), off);
export const sd = (rs2, rs1, off) => sType(0x23, 3, preg(rs1), storeReg(rs2), off);

export const beq = (rs1, rs2, off = 0) => bType(0x63, 0, rs1, rs2, off);
export const bne = (rs1, rs2, off = 0) => bType(0x63, 1, rs1, rs2, off);
export const blt = (rs1, rs2, off = 0) => bType(0x63, 4, rs1, rs2, off);
export const bge = (rs1, rs2, off = 0) => bType(0x63, 5, rs1, rs2, off);
export const bltu = (rs1, rs2, off = 0) => bType(0x63, 6, rs1, rs2, off);
export const bgeu = (rs1, rs2, off = 0) => bType(0x63, 7, rs1, rs2, off);

export const lui = (rd, imm20) => uType(0x37, preg(rd), imm20);
export const auipc = (rd, imm20) => uType(0x17, preg(rd), imm20);
export const jal = (rd, off = 0) => jTypeRaw(0x6f, preg(rd), off);
export const jalr = (rd, rs1, off = 0) => iType(0x67, 0, preg(rd), preg(rs1), off);
export const ecall = () => 0x00000073;
export const ebreak = () => 0x00100073;
export const fence = () => 0x0ff0000f;

// --- floating point (RV64 D) ------------------------------------------------

const fpType = (funct7, rd, rs1, rs2, funct3 = 0) =>
  u32(((funct7 & 0x7f) << 25) | ((rs2 & 31) << 20) | ((rs1 & 31) << 15) |
    ((funct3 & 7) << 12) | ((rd & 31) << 7) | 0x53);

export const fadd = (rd, rs1, rs2) => fpType(0x01, rd, rs1, rs2, 7);
export const fsub = (rd, rs1, rs2) => fpType(0x05, rd, rs1, rs2, 7);
export const fmul = (rd, rs1, rs2) => fpType(0x09, rd, rs1, rs2, 7);
export const fdiv = (rd, rs1, rs2) => fpType(0x0d, rd, rs1, rs2, 7);
/** FSGNJN.D rd, rs1, rs1 — negate. */
export const fneg = (rd, rs1) => fpType(0x11, rd, rs1, rs1, 1);
export const fmvdx = (rd, rs1) => fpType(0x79, rd, rs1, 0);
export const fmvxd = (rd, rs1) => fpType(0x71, rd, rs1, 0);
/** FCVT.D.L — signed 64-bit integer -> double. */
export const scvtf = (rd, rs1) => fpType(0x69, rd, preg(rs1), 2, 7);
/** FCVT.L.D — double -> signed 64-bit integer, truncating. */
export const fcvtzs = (rd, rs1) => fpType(0x61, preg(rd), rs1, 2, 7);
/** FEQ.D/FLT.D/FLE.D — write 0/1 to the FP scratch register. */
export const feq = (rs1, rs2) => fpType(0x51, X.gp, rs1, rs2, 2);
export const flt = (rs1, rs2) => fpType(0x51, X.gp, rs1, rs2, 1);
export const fle = (rs1, rs2) => fpType(0x51, X.gp, rs1, rs2, 0);
/** FMOV Dd, Xn (logical GPR -> FP register). */
export const fmovFromGpr = (rd, rn) => fmvdx(rd, preg(rn));
/** FMOV Xd, Dn (FP register -> logical GPR). */
export const fmovToGpr = (rd, rn) => fmvxd(preg(rd), rn);

// --- AArch64-compatible vocabulary -----------------------------------------

/**
 * Load an unsigned 64-bit constant into a logical register using only that
 * register. Returns one or more words.
 * @param {number} rd @param {number|bigint} value
 * @returns {number|number[]}
 */
export function movImm(rd, value) {
  const v = BigInt.asUintN(64, BigInt(value));
  const r = preg(rd);
  if (v === 0n) return addi(rd, ZERO, 0);
  const signed = BigInt.asIntN(64, v);
  if (signed >= -2048n && signed <= 2047n) return addi(rd, ZERO, Number(signed));
  if (v <= 0xffffffffn) {
    // 32-bit constant: lui + addi, then zero-extend when bit 31 is set.
    const wide = Number(v);
    const hi = ((wide + 0x800) >>> 12) & 0xfffff;
    const lo = wide & 0xfff;
    const words = [lui(rd, hi), addi(rd, rd, lo < 0x800 ? lo : lo - 0x1000)];
    if (wide >= 0x80000000) words.push(slli(rd, rd, 32), srli(rd, rd, 32));
    return words;
  }
  // 64-bit constant: 20 high bits, then four 11-bit chunks.
  const c0 = Number((v >> 44n) & 0xfffffn);
  const chunks = [1, 2, 3, 4].map((i) => Number((v >> BigInt(44 - i * 11)) & 0x7ffn));
  /** @type {number[]} */
  const words = [];
  if (c0 === 0) words.push(addi(rd, ZERO, 0));
  else {
    const hi = ((c0 + 0x800) >>> 12) & 0xfffff;
    const lo = c0 & 0xfff;
    words.push(lui(rd, hi), addi(rd, rd, lo < 0x800 ? lo : lo - 0x1000));
  }
  for (const c of chunks) {
    words.push(slli(rd, rd, 11), addi(rd, rd, c));
  }
  return words.length === 1 ? words[0] : words;
}

/** MOVZ-compatible alias: load `imm16 << (16*hw)`. */
export const movz = (rd, imm16, hw = 0) =>
  movImm(rd, BigInt(imm16 & 0xffff) << BigInt(hw * 16));

/** MOVK-compatible alias: OR `imm16 << (16*hw)` into rd. */
export const movk = (rd, imm16, hw = 0) => [
  movImm(SCRATCH, BigInt(imm16 & 0xffff) << BigInt(hw * 16)),
  or(rd, rd, SCRATCH),
];

export const movReg = (rd, rm) => addi(rd, rm, 0);
export const ret = () => jalr(ZERO, 30, 0);
export const br = (rn) => jalr(ZERO, rn, 0);
export const svc = () => ecall();

/** ADD/SUB with an arbitrary immediate (uses scratch when out of range). */
function addImmWords(op, rd, rn, imm) {
  const v = Number(imm);
  const signed = op === 'add' ? v : -v;
  if (signed >= -2048 && signed <= 2047) return addi(rd, rn, signed);
  return [movImm(SCRATCH, BigInt(op === 'add' ? v : -v)), add(rd, rn, SCRATCH)];
}
export const addImm = (rd, rn, imm) => addImmWords('add', rd, rn, imm);
export const subImm = (rd, rn, imm) => addImmWords('sub', rd, rn, imm);

export const addReg = (rd, rn, rm) => add(rd, rn, rm);
export const subReg = (rd, rn, rm) => sub(rd, rn, rm);
export const andReg = (rd, rn, rm) => and(rd, rn, rm);
export const orrReg = (rd, rn, rm) => or(rd, rn, rm);
export const eorReg = (rd, rn, rm) => xor(rd, rn, rm);
export const neg = (rd, rm) => sub(rd, ZERO, rm);
export const sdiv = (rd, rn, rm) => div(rd, rn, rm);
export const udiv = (rd, rn, rm) => divu(rd, rn, rm);
export const msub = (rd, rn, rm, ra) => [mul(SCRATCH, rn, rm), sub(rd, ra, SCRATCH)];

export const addRegShift = (rd, rn, rm, shift) =>
  shift === 0 ? add(rd, rn, rm) : [slli(SCRATCH, rm, shift), add(rd, rn, SCRATCH)];

/** Zero-extend the low 32 bits of a register in place. */
const zextW = (rd) => [slli(rd, rd, 32), srli(rd, rd, 32)];

export const addReg32 = (rd, rn, rm) => addw(rd, rn, rm);
export const subReg32 = (rd, rn, rm) => subw(rd, rn, rm);
export const andReg32 = (rd, rn, rm) => [and(rd, rn, rm), ...zextW(rd)];
export const orrReg32 = (rd, rn, rm) => [or(rd, rn, rm), ...zextW(rd)];
export const eorReg32 = (rd, rn, rm) => [xor(rd, rn, rm), ...zextW(rd)];
export const mul32 = (rd, rn, rm) => mulw(rd, rn, rm);
export const sdiv32 = (rd, rn, rm) => divw(rd, rn, rm);
export const udiv32 = (rd, rn, rm) => divuw(rd, rn, rm);
export const lslv32 = (rd, rn, rm) => sllw(rd, rn, rm);
export const lsrv32 = (rd, rn, rm) => srlw(rd, rn, rm);
export const asrv32 = (rd, rn, rm) => sraw(rd, rn, rm);

export const lslv = (rd, rn, rm) => sll(rd, rn, rm);
export const lsrv = (rd, rn, rm) => srl(rd, rn, rm);
export const asrv = (rd, rn, rm) => sra(rd, rn, rm);

export const lslImm = (rd, rn, shift, bits = 64) =>
  (bits === 32 ? (shift === 0 ? addw(rd, rn, 0) : slliw(rd, rn, shift)) : slli(rd, rn, shift));
export const lsrImm = (rd, rn, shift, bits = 64) =>
  (bits === 32 ? (shift === 0 ? addw(rd, rn, 0) : srliw(rd, rn, shift)) : srli(rd, rn, shift));
export const asrImm = (rd, rn, shift, bits = 64) =>
  (bits === 32 ? (shift === 0 ? addw(rd, rn, 0) : sraiw(rd, rn, shift)) : srai(rd, rn, shift));

/** Rotate right by an immediate. */
export const rorImm = (rd, rn, imm, bits = 64) => {
  const width = bits === 32 ? 32 : 64;
  const n = imm & (width - 1);
  if (n === 0) return movReg(rd, rn);
  return [
    bits === 32 ? srliw(rd, rn, n) : srli(rd, rn, n),
    bits === 32 ? slliw(SCRATCH, rn, (width - n) & 31) : slli(SCRATCH, rn, (width - n) & 63),
    or(rd, rd, SCRATCH),
  ];
};

/** Narrow a register in place to 8/16/32 bits. */
export function truncReg(rd, bits, unsigned) {
  const r = rd;
  switch (bits) {
    case 8:
      return unsigned ? andi(r, r, 0xff) : [slli(r, r, 56), srai(r, r, 56)];
    case 16:
      return unsigned ? [slli(r, r, 48), srli(r, r, 48)] : [slli(r, r, 48), srai(r, r, 48)];
    case 32:
      return unsigned ? zextW(r) : addiw(r, r, 0);
    default:
      return null;
  }
}

const andi = (rd, rs1, imm) => iType(0x13, 7, preg(rd), preg(rs1), imm);

/** Byte swaps. */
export const bswap16 = (rd, rn = rd) => [
  slli(SCRATCH, rn, 8),
  srli(rd, rn, 8),
  or(rd, rd, SCRATCH),
  andi(rd, rd, 0xffff),
];
export const bswap32 = (rd, rn = rd) => bswap64(rd, rn, 32);
export const bswap64 = (rd, rn = rd, bits = 64) => {
  // Classic mask/shift network, done with the scratch register.
  const words = [];
  if (bits === 64) {
    words.push(movImm(SCRATCH, 0x00ff00ff00ff00ffn), and(rd, rn, SCRATCH));
    words.push(slli(rd, rd, 8));
    words.push(movImm(SCRATCH, 0xff00ff00ff00ff00n), and(SCRATCH, rn, SCRATCH));
    words.push(srli(SCRATCH, SCRATCH, 8), or(rd, rd, SCRATCH));
    words.push(movImm(SCRATCH, 0x0000ffff0000ffffn));
    words.push(and(SCRATCH, SCRATCH, rd), slli(rd, rd, 16), or(rd, rd, SCRATCH));
  } else {
    words.push(slli(rd, rn, 24));
    words.push(slli(SCRATCH, rn, 8), andi(SCRATCH, SCRATCH, 0x00ff0000), or(rd, rd, SCRATCH));
    words.push(srli(SCRATCH, rn, 8), andi(SCRATCH, SCRATCH, 0x0000ff00), or(rd, rd, SCRATCH));
    words.push(srli(SCRATCH, rn, 24), andi(SCRATCH, SCRATCH, 0x000000ff), or(rd, rd, SCRATCH));
  }
  return words;
};

// --- comparison markers -----------------------------------------------------

class Cmp {
  constructor(kind, rn, rm, imm) {
    this.kind = kind;
    this.rn = rn;
    this.rm = rm;
    this.imm = imm;
  }
}

/** CMP rn, rm (consumed by the next `Asm.bcond`). */
export const cmpReg = (rn, rm) => new Cmp('int', rn, rm, undefined);
/** CMP rn, #imm. */
export const cmpImm = (rn, imm) => new Cmp('int', rn, undefined, imm);
/** FCMP rn, rm. */
export const fcmp = (rn, rm) => new Cmp('float', rn, rm, undefined);

// --- memory helpers ---------------------------------------------------------

function memWords(load, rd, base, off) {
  if (off >= -2048 && off <= 2047) return load(rd, base, off);
  return [movImm(SCRATCH, BigInt(off)), add(SCRATCH, base, SCRATCH), load(rd, SCRATCH, 0)];
}

export const ldr = (rt, rn, off) => memWords(ld, rt, rn, off);
export const str = (rt, rn, off) => memWords(sd, rt, rn, off);
export const ldrb = (rt, rn, off) => memWords(lbu, rt, rn, off);
export const strb = (rt, rn, off) => memWords(sb, rt, rn, off);
export const ldrh = (rt, rn, off) => memWords(lhu, rt, rn, off);
export const ldrsh = (rt, rn, off) => memWords(lh, rt, rn, off);
export const strh = (rt, rn, off) => memWords(sh, rt, rn, off);
export const ldr32 = (rt, rn, off) => memWords(lw, rt, rn, off);
export const str32 = (rt, rn, off) => memWords(sw, rt, rn, off);
export const ldur = (rt, rn, off) => memWords(ld, rt, rn, off);
export const stur = (rt, rn, off) => memWords(sd, rt, rn, off);
export const ldur32 = (rt, rn, off) => memWords(lw, rt, rn, off);
export const stur32 = (rt, rn, off) => memWords(sw, rt, rn, off);

/** STP pre-index: [rn + off] = {ra, rb}; rn += off. */
export const stpPre = (ra, rb, rn, off) => [
  addImm(rn, rn, off),
  sd(ra, rn, 0),
  sd(rb, rn, 8),
];
/** LDP post-index: {ra, rb} = [rn]; rn += off. */
export const ldpPost = (ra, rb, rn, off) => [
  ld(ra, rn, 0),
  ld(rb, rn, 8),
  addImm(rn, rn, off),
];
/** STP unsigned offset. */
export const stp = (ra, rb, rn, off) => [sd(ra, rn, off), sd(rb, rn, off + 8)];
/** STR pre-index. */
export const strPre = (rt, rn, off) => [addImm(rn, rn, off), sd(rt, rn, 0)];
/** LDR post-index. */
export const ldrPost = (rt, rn, off) => [ld(rt, rn, 0), addImm(rn, rn, off)];

/** Placeholder ADRP-compatible alias (kept for source compatibility). */
export const adrp = (rd) => lui(rd, 0);

// --- assembler --------------------------------------------------------------

/**
 * Two-pass assembler. `words` is an array of 32-bit instructions; labels are
 * word indexes. Branches and absolute-address pairs are patched in finalize().
 */
export class Asm {
  /** @param {number} base absolute virtual address of word 0 */
  constructor(base) {
    this.base = base;
    /** @type {number[]} */
    this.words = [];
    /** @type {Map<string, number>} */
    this.labels = new Map();
    /** @type {any[]} */
    this.fixups = [];
    /** @type {Cmp|null} */
    this.pendingCmp = null;
    /** @type {number[]} absolute immediate words (unused by ELF) */
    this.relocs = [];
  }

  /** @param {number|number[]|Cmp} word */
  emit(word) {
    if (word instanceof Cmp) {
      this.pendingCmp = word;
      return this.words.length;
    }
    if (Array.isArray(word)) {
      for (const w of word) this.emit(w);
      return this.words.length;
    }
    if (typeof word !== 'number' || !Number.isFinite(word)) {
      throw new Error(`Asm.emit: invalid instruction word ${String(word)}`);
    }
    this.words.push(word >>> 0);
    return this.words.length - 1;
  }

  /** @param {string} name */
  label(name) {
    if (this.labels.has(name)) throw new Error(`duplicate label ${name}`);
    this.labels.set(name, this.words.length);
  }

  /** Splice `n` zero words at `at`, shifting labels and fixups. */
  insert(at, n) {
    if (n <= 0) return;
    this.words.splice(at, 0, ...new Array(n).fill(0));
    for (const [name, w] of [...this.labels]) {
      if (w >= at) this.labels.set(name, w + n);
    }
    for (const f of this.fixups) if (f.at >= at) f.at += n;
  }

  pc() {
    return this.base + this.words.length * 4;
  }

  movImm(rd, value) {
    this.emit(movImm(rd, value));
  }

  /** Load an absolute address (label name or numeric vaddr). */
  addr(rd, target) {
    const at = this.words.length;
    this.emit(lui(rd, 0));
    this.emit(addi(rd, rd, 0));
    if (typeof target === 'string') {
      this.fixups.push({ type: 'addr', at, rd, label: target });
    } else {
      this.patchAddr(at, rd, target);
    }
  }

  patchAddr(at, rd, address) {
    const hi = ((address + 0x800) >>> 12) & 0xfffff;
    const lo = address & 0xfff;
    this.words[at] = lui(rd, hi);
    this.words[at + 1] = addi(rd, rd, lo < 0x800 ? lo : lo - 0x1000);
  }

  b(label) {
    const at = this.emit(jal(ZERO, 0));
    this.fixups.push({ type: 'jal', at, label });
  }

  bl(label) {
    const at = this.emit(jal(30, 0));
    this.fixups.push({ type: 'jal', at, label });
  }

  cbz(rt, label) {
    const at = this.emit(beq(rt, ZERO, 0));
    this.fixups.push({ type: 'branch', at, label });
  }

  cbnz(rt, label) {
    const at = this.emit(bne(rt, ZERO, 0));
    this.fixups.push({ type: 'branch', at, label });
  }

  /**
   * Branch if the pending comparison is true. Emitted as an inverted short
   * branch over a `jal` so the reach is the jal's ±1 MiB and the branch range
   * limit never applies to generated code.
   */
  bcond(cond, label) {
    const cmp = this.pendingCmp;
    if (!cmp) throw new Error('bcond without a preceding cmp');
    this.pendingCmp = null;
    let condWord;
    if (cmp.kind === 'float') {
      // FEQ.D/FLT.D write their 0/1 result straight into the integer scratch
      // register, so the branch does not need a cross-file move.
      if (cond === COND.EQ || cond === COND.NE) this.emit(feq(cmp.rn, cmp.rm));
      else if (cond === COND.LT || cond === COND.GE) this.emit(flt(cmp.rn, cmp.rm));
      else if (cond === COND.GT || cond === COND.LE) this.emit(flt(cmp.rm, cmp.rn));
      else throw new Error(`unsupported float condition ${cond}`);
      // The compare above yields 1 when its natural predicate holds. For the
      // negated conditions (NE/GE/LE) that natural predicate is the complement
      // of `cond`, so the skip branch has to test the opposite value.
      const negate = cond === COND.NE || cond === COND.GE || cond === COND.LE;
      condWord = negate ? bne(SCRATCH, ZERO, 8) : beq(SCRATCH, ZERO, 8);
    } else {
      let rn = cmp.rn;
      let rm = cmp.rm;
      if (cmp.imm !== undefined) {
        if (cmp.imm === 0) rm = ZERO;
        else {
          this.emit(movImm(SCRATCH, BigInt(cmp.imm)));
          rm = SCRATCH;
        }
      }
      switch (cond) {
        case COND.EQ: condWord = bne(rn, rm, 8); break;
        case COND.NE: condWord = beq(rn, rm, 8); break;
        case COND.LT: condWord = bge(rn, rm, 8); break;
        case COND.GE: condWord = blt(rn, rm, 8); break;
        case COND.GT: condWord = bge(rm, rn, 8); break;
        case COND.LE: condWord = blt(rm, rn, 8); break;
        case COND.HI: condWord = bgeu(rm, rn, 8); break;
        case COND.LS: condWord = bltu(rm, rn, 8); break;
        case COND.CS: condWord = bltu(rn, rm, 8); break;
        case COND.CC: condWord = bgeu(rn, rm, 8); break;
        case COND.MI: condWord = bge(rn, ZERO, 8); break;
        case COND.PL: condWord = blt(rn, ZERO, 8); break;
        default: throw new Error(`unsupported integer condition ${cond}`);
      }
    }
    this.emit(condWord);
    const at = this.emit(jal(ZERO, 0));
    this.fixups.push({ type: 'jal', at, label });
  }

  finalize() {
    for (const f of this.fixups) {
      if (f.type === 'addr') {
        const target = this.labels.get(f.label);
        if (target === undefined) throw new Error(`undefined label ${f.label}`);
        this.patchAddr(f.at, f.rd, this.base + target * 4);
        continue;
      }
      const target = this.labels.get(f.label);
      if (target === undefined) throw new Error(`undefined label ${f.label}`);
      const delta = (target - f.at) * 4;
      if (f.type === 'jal') {
        if (delta < -(1 << 20) || delta >= 1 << 20) {
          throw new Error(`branch out of range: ${f.label}`);
        }
        // Keep the rd field from the placeholder (x0 for b, x1 for bl).
        const rd = (this.words[f.at] >>> 7) & 31;
        this.words[f.at] = jTypeRaw(0x6f, rd, delta);
      } else if (f.type === 'branch') {
        if (delta < -(1 << 12) || delta >= 1 << 12) {
          throw new Error(`conditional branch out of range: ${f.label}`);
        }
        const opcode = this.words[f.at] & 0x7f;
        const funct3 = (this.words[f.at] >>> 12) & 7;
        const rs1 = (this.words[f.at] >>> 15) & 31;
        const rs2 = (this.words[f.at] >>> 20) & 31;
        this.words[f.at] = bTypeRaw(opcode, funct3, rs1, rs2, delta);
      }
    }
    const buf = Buffer.allocUnsafe(this.words.length * 4);
    for (let i = 0; i < this.words.length; i++) buf.writeUInt32LE(this.words[i], i * 4);
    return buf;
  }
}
