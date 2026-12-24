/**
 * AArch64 instruction encoder and two-pass assembler.
 *
 * Every encoding here is checked byte-for-byte against llvm-mc in
 * tools/verify-encodings.ms. Nothing in this file depends on a toolchain: it is
 * the toolchain.
 */

/** Condition codes. */
export const COND = Object.freeze({
  EQ: 0x0, NE: 0x1, CS: 0x2, CC: 0x3,
  MI: 0x4, PL: 0x5, VS: 0x6, VC: 0x7,
  HI: 0x8, LS: 0x9, GE: 0xa, LT: 0xb,
  GT: 0xc, LE: 0xd, AL: 0xe, NV: 0xf,
});

/** All encoders return an unsigned 32-bit word. */
const u32 = (x) => x >>> 0;

/** MOVZ Xd, #imm16, LSL #(16*hw) */
export const movz = (rd, imm16, hw = 0) =>
  u32(0xd2800000 | ((hw & 3) << 21) | ((imm16 & 0xffff) << 5) | (rd & 31));

/** MOVK Xd, #imm16, LSL #(16*hw) */
export const movk = (rd, imm16, hw = 0) =>
  u32(0xf2800000 | ((hw & 3) << 21) | ((imm16 & 0xffff) << 5) | (rd & 31));

/** ADD Xd, Xn, #imm12 */
export const addImm = (rd, rn, imm12) =>
  u32(0x91000000 | ((imm12 & 0xfff) << 10) | ((rn & 31) << 5) | (rd & 31));

/** SUB Xd, Xn, #imm12 */
export const subImm = (rd, rn, imm12) =>
  u32(0xd1000000 | ((imm12 & 0xfff) << 10) | ((rn & 31) << 5) | (rd & 31));

/** ADD Xd, Xn, Xm */
export const addReg = (rd, rn, rm) =>
  u32(0x8b000000 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));

/** ADD Xd, Xn, Xm, LSL #shift (shifted register; shift 0..63). */
export const addRegShift = (rd, rn, rm, shift) =>
  u32(0x8b000000 | ((rm & 31) << 16) | ((shift & 0x3f) << 10) |
    ((rn & 31) << 5) | (rd & 31));

/**
 * Narrow `rd` to `bits` (8/16/32) in place, zero- or sign-extending to 64 bits.
 * Returns null for widths with no single-instruction form.
 * @param {number} rd @param {number} bits @param {boolean} unsigned
 */
export const truncReg = (rd, bits, unsigned) => {
  const r = rd & 31;
  const rr = (r << 5) | r;
  switch (bits) {
    case 32: return unsigned ? u32(0xd3407c00 | rr) : u32(0x93407c00 | rr); // uxtw/sxtw
    case 16: return unsigned ? u32(0x53003c00 | rr) : u32(0x93403c00 | rr); // uxth/sxth
    case 8: return unsigned ? u32(0x53001c00 | rr) : u32(0x93401c00 | rr);  // uxtb/sxtb
    default: return null;
  }
};

/** SUB Xd, Xn, Xm */
export const subReg = (rd, rn, rm) =>
  u32(0xcb000000 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));

// --- W-register (32-bit) arithmetic forms ----------------------------------
// Writing Wd zeroes the upper half of Xd, so an unsigned 32-bit C result is
// canonical right after the op and the explicit uxtw trunc disappears.

/** ADD Wd, Wn, Wm (zero-extends Wd's upper half in Xd) */
export const addReg32 = (rd, rn, rm) =>
  u32(0x0b000000 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));
/** SUB Wd, Wn, Wm */
export const subReg32 = (rd, rn, rm) =>
  u32(0x4b000000 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));
/** AND Wd, Wn, Wm */
export const andReg32 = (rd, rn, rm) =>
  u32(0x0a000000 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));
/** ORR Wd, Wn, Wm */
export const orrReg32 = (rd, rn, rm) =>
  u32(0x2a000000 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));
/** EOR Wd, Wn, Wm */
export const eorReg32 = (rd, rn, rm) =>
  u32(0x4a000000 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));
/** MUL Wd, Wn, Wm */
export const mul32 = (rd, rn, rm) =>
  u32(0x1b007c00 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));
/** SDIV Wd, Wn, Wm */
export const sdiv32 = (rd, rn, rm) =>
  u32(0x1ac00c00 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));
/** UDIV Wd, Wn, Wm */
export const udiv32 = (rd, rn, rm) =>
  u32(0x1ac00800 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));
/** LSLV Wd, Wn, Wm */
export const lslv32 = (rd, rn, rm) =>
  u32(0x1ac02000 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));
/** LSRV Wd, Wn, Wm */
export const lsrv32 = (rd, rn, rm) =>
  u32(0x1ac02400 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));
/** ASRV Wd, Wn, Wm */
export const asrv32 = (rd, rn, rm) =>
  u32(0x1ac02800 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));

/** AND Xd, Xn, Xm */
export const andReg = (rd, rn, rm) =>
  u32(0x8a000000 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));

/** ORR Xd, Xn, Xm */
export const orrReg = (rd, rn, rm) =>
  u32(0xaa000000 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));

/** EOR Xd, Xn, Xm */
export const eorReg = (rd, rn, rm) =>
  u32(0xca000000 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));

/** LSLV Xd, Xn, Xm */
export const lslv = (rd, rn, rm) =>
  u32(0x9ac02000 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));

/** LSRV Xd, Xn, Xm */
export const lsrv = (rd, rn, rm) =>
  u32(0x9ac02400 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));

/** ASRV Xd, Xn, Xm */
export const asrv = (rd, rn, rm) =>
  u32(0x9ac02800 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));

/**
 * Immediate shifts. `bits` selects the W (32-bit) or X (64-bit) form; the
 * W forms zero-extend the destination. Counts are masked to the operand
 * width by the instruction, so callers pass 0..bits-1.
 */
export const lsrImm = (rd, rn, shift, bits = 64) => {
  const width = bits === 64 ? 64 : 32;
  const base = bits === 64 ? 0xd3400000 : 0x53000000;
  return u32(base | ((shift & (width - 1)) << 16) | ((width - 1) << 10) |
    ((rn & 31) << 5) | (rd & 31));
};
export const asrImm = (rd, rn, shift, bits = 64) => {
  const width = bits === 64 ? 64 : 32;
  const base = bits === 64 ? 0x93400000 : 0x13000000;
  return u32(base | ((shift & (width - 1)) << 16) | ((width - 1) << 10) |
    ((rn & 31) << 5) | (rd & 31));
};
export const lslImm = (rd, rn, shift, bits = 64) => {
  const width = bits === 64 ? 64 : 32;
  if (shift === 0) return movReg(rd, rn);
  const base = bits === 64 ? 0xd3400000 : 0x53000000;
  const immr = (width - shift) & (width - 1);
  const imms = (width - 1 - shift) & (width - 1);
  return u32(base | (immr << 16) | (imms << 10) | ((rn & 31) << 5) | (rd & 31));
};

/**
 * ROR Wd/Xd, Wn/Xn, #imm — an alias for `EXTR d, n, n, #imm`. `bits` selects
 * the 32-bit (W) or 64-bit (X) form; the 32-bit form zero-extends the result.
 * @param {number} rd @param {number} rn @param {number} imm @param {number} [bits=32]
 */
export const rorImm = (rd, rn, imm, bits = 32) => {
  const sf = bits === 64 ? 1 : 0;
  return u32((sf << 31) | 0x13800000 | (sf << 22) |
    ((rn & 31) << 16) | ((imm & 63) << 10) | ((rn & 31) << 5) | (rd & 31));
};

/** REV16 Wd, Wn — reverse the bytes inside each 16-bit halfword. */
export const bswap16 = (rd, rn = rd) =>
  u32(0x5ac00400 | ((rn & 31) << 5) | (rd & 31));
/** REV Wd, Wn — reverse the four bytes of a 32-bit value. */
export const bswap32 = (rd, rn = rd) =>
  u32(0x5ac00800 | ((rn & 31) << 5) | (rd & 31));
/** REV Xd, Xn — reverse the eight bytes of a 64-bit value. */
export const bswap64 = (rd, rn = rd) =>
  u32(0xdac00c00 | ((rn & 31) << 5) | (rd & 31));
/** MUL Xd, Xn, Xm (MADD Xd, Xn, Xm, XZR) */
export const mul = (rd, rn, rm) =>
  u32(0x9b007c00 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));

/** SDIV Xd, Xn, Xm */
export const sdiv = (rd, rn, rm) =>
  u32(0x9ac00c00 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));

/** UDIV Xd, Xn, Xm */
export const udiv = (rd, rn, rm) =>
  u32(0x9ac00800 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));

/** MSUB Xd, Xn, Xm, Xa  =>  Xd = Xa - Xn * Xm */
export const msub = (rd, rn, rm, ra) =>
  u32(0x9b008000 | ((rm & 31) << 16) | ((ra & 31) << 10) | ((rn & 31) << 5) | (rd & 31));

/** CMP Xn, Xm (SUBS XZR, Xn, Xm) */
export const cmpReg = (rn, rm) =>
  u32(0xeb000000 | ((rm & 31) << 16) | ((rn & 31) << 5) | 31);

/** CMP Xn, #imm12 (SUBS XZR, Xn, #imm12) */
export const cmpImm = (rn, imm12) =>
  u32(0xf1000000 | ((imm12 & 0xfff) << 10) | ((rn & 31) << 5) | 31);

/** NEG Xd, Xm (SUB Xd, XZR, Xm) */
export const neg = (rd, rm) =>
  u32(0xcb0003e0 | ((rm & 31) << 16) | (rd & 31));

/** MOV Xd, Xm (ORR Xd, XZR, Xm) */
export const movReg = (rd, rm) =>
  u32(0xaa0003e0 | ((rm & 31) << 16) | (rd & 31));

// --- scalar floating point (double precision) ------------------------------
// Values are carried as raw 64-bit words in X registers; these move between
// the general and floating register files or operate on D registers.

/** FMOV Dd, Xn (general -> double bits) */
export const fmovFromGpr = (rd, rn) =>
  u32(0x9e670000 | ((rn & 31) << 5) | (rd & 31));
/** FMOV Xd, Dn (double bits -> general) */
export const fmovToGpr = (rd, rn) =>
  u32(0x9e660000 | ((rn & 31) << 5) | (rd & 31));
/** FADD Dd, Dn, Dm */
export const fadd = (rd, rn, rm) =>
  u32(0x1e602800 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));
/** FSUB Dd, Dn, Dm */
export const fsub = (rd, rn, rm) =>
  u32(0x1e603800 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));
/** FMUL Dd, Dn, Dm */
export const fmul = (rd, rn, rm) =>
  u32(0x1e600800 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));
/** FDIV Dd, Dn, Dm */
export const fdiv = (rd, rn, rm) =>
  u32(0x1e601800 | ((rm & 31) << 16) | ((rn & 31) << 5) | (rd & 31));
/** FCMP Dn, Dm */
export const fcmp = (rn, rm) =>
  u32(0x1e602000 | ((rm & 31) << 16) | ((rn & 31) << 5));
/** SCVTF Dd, Xn (signed integer -> double) */
export const scvtf = (rd, rn) =>
  u32(0x9e620000 | ((rn & 31) << 5) | (rd & 31));
/** FCVTZS Xd, Dn (double -> signed integer, truncating) */
export const fcvtzs = (rd, rn) =>
  u32(0x9e780000 | ((rn & 31) << 5) | (rd & 31));
/** FNEG Dd, Dn */
export const fneg = (rd, rn) =>
  u32(0x1e614000 | ((rn & 31) << 5) | (rd & 31));

/** RET (X30) */
export const ret = () => 0xd65f03c0;
/** BR Xn */
export const br = (rn) => u32(0xd61f0000 | ((rn & 31) << 5));
/** SVC #0 */
export const svc = (imm16 = 0) => u32(0xd4000001 | ((imm16 & 0xffff) << 5));

/** LDR Xt, [Xn, #uimm12*8] (falls back to the unscaled form for negative
 *  or unaligned offsets, which the unsigned encoding cannot represent) */
export const ldr = (rt, rn, byteOff) => {
  if (byteOff < 0 || (byteOff & 7) !== 0) return ldur(rt, rn, byteOff);
  return u32(0xf9400000 | ((byteOff >> 3) & 0xfff) << 10 | ((rn & 31) << 5) | (rt & 31));
};
/** STR Xt, [Xn, #uimm12*8] */
export const str = (rt, rn, byteOff) => {
  if (byteOff < 0 || (byteOff & 7) !== 0) return stur(rt, rn, byteOff);
  return u32(0xf9000000 | ((byteOff >> 3) & 0xfff) << 10 | ((rn & 31) << 5) | (rt & 31));
};
/** LDRB Wt, [Xn, #uimm12] (falls back to LDURB for negative offsets) */
export const ldrb = (rt, rn, byteOff) => {
  if (byteOff < 0 || byteOff > 0xfff) {
    return u32(0x38400000 | ((byteOff & 0x1ff) << 12) | ((rn & 31) << 5) | (rt & 31));
  }
  return u32(0x39400000 | ((byteOff & 0xfff) << 10) | ((rn & 31) << 5) | (rt & 31));
};
/** LDRH Wt, [Xn, #uimm12] — zero-extend 16-bit load */
export const ldrh = (rt, rn, byteOff) => {
  if (byteOff < 0 || byteOff > 0xfff) {
    return u32(0x78400000 | ((byteOff & 0x1ff) << 12) | ((rn & 31) << 5) | (rt & 31));
  }
  return u32(0x79400000 | ((byteOff & 0xfff) << 10) | ((rn & 31) << 5) | (rt & 31));
};
/** LDRSH Xt, [Xn, #uimm12] — sign-extend 16-bit load */
export const ldrsh = (rt, rn, byteOff) =>
  u32(0x79c00000 | ((byteOff & 0xfff) << 10) | ((rn & 31) << 5) | (rt & 31));
/** STRB Wt, [Xn, #uimm12] (falls back to STURB for negative offsets) */
export const strb = (rt, rn, byteOff) => {
  if (byteOff < 0 || byteOff > 0xfff) {
    return u32(0x38000000 | ((byteOff & 0x1ff) << 12) | ((rn & 31) << 5) | (rt & 31));
  }
  return u32(0x39000000 | ((byteOff & 0xfff) << 10) | ((rn & 31) << 5) | (rt & 31));
};
/** STRH Wt, [Xn, #uimm12] — 16-bit store */
export const strh = (rt, rn, byteOff) => {
  if (byteOff < 0 || byteOff > 0xfff) {
    return u32(0x78000000 | ((byteOff & 0x1ff) << 12) | ((rn & 31) << 5) | (rt & 31));
  }
  return u32(0x79000000 | ((byteOff & 0xfff) << 10) | ((rn & 31) << 5) | (rt & 31));
};
/** LDR Wt, [Xn, #uimm12*4] — zero-extend 32-bit load */
export const ldr32 = (rt, rn, byteOff) => {
  if (byteOff < 0 || (byteOff & 3) !== 0) return ldur32(rt, rn, byteOff);
  return u32(0xb9400000 | ((byteOff >> 2) & 0xfff) << 10 | ((rn & 31) << 5) | (rt & 31));
};
/** STR Wt, [Xn, #uimm12*4] — 32-bit store */
export const str32 = (rt, rn, byteOff) => {
  if (byteOff < 0 || (byteOff & 3) !== 0) return stur32(rt, rn, byteOff);
  return u32(0xb9000000 | ((byteOff >> 2) & 0xfff) << 10 | ((rn & 31) << 5) | (rt & 31));
};
/** LDUR Wt, [Xn, #simm9] (unscaled 32-bit) */
export const ldur32 = (rt, rn, off) =>
  u32(0xb8400000 | (((off & 0x1ff) << 12)) | ((rn & 31) << 5) | (rt & 31));
/** STUR Wt, [Xn, #simm9] (unscaled 32-bit) */
export const stur32 = (rt, rn, off) =>
  u32(0xb8000000 | (((off & 0x1ff) << 12)) | ((rn & 31) << 5) | (rt & 31));

/** LDUR Xt, [Xn, #simm9] (unscaled) */
export const ldur = (rt, rn, off) =>
  u32(0xf8400000 | (((off & 0x1ff) << 12)) | ((rn & 31) << 5) | (rt & 31));
/** STUR Xt, [Xn, #simm9] (unscaled) */
export const stur = (rt, rn, off) =>
  u32(0xf8000000 | (((off & 0x1ff) << 12)) | ((rn & 31) << 5) | (rt & 31));

/** STP Xa, Xb, [Xn, #simm7*8]! (pre-index) */
export const stpPre = (ra, rb, rn, off) =>
  u32(0xa9800000 | (((off >> 3) & 0x7f) << 15) | ((rb & 31) << 10) | ((rn & 31) << 5) | (ra & 31));
/** LDP Xa, Xb, [Xn], #simm7*8 (post-index) */
export const ldpPost = (ra, rb, rn, off) =>
  u32(0xa8c00000 | (((off >> 3) & 0x7f) << 15) | ((rb & 31) << 10) | ((rn & 31) << 5) | (ra & 31));
/** STP Xa, Xb, [Xn, #simm7*8] (unsigned offset) */
export const stp = (ra, rb, rn, off) =>
  u32(0x29000000 | (((off >> 3) & 0x7f) << 15) | ((rb & 31) << 10) | ((rn & 31) << 5) | (ra & 31));

/** STR Xt, [Xn, #simm9]! (pre-index push) */
export const strPre = (rt, rn, off) =>
  u32(0xf8000c00 | (((off & 0x1ff) << 12)) | ((rn & 31) << 5) | (rt & 31));
/** LDR Xt, [Xn], #simm9 (post-index pop) */
export const ldrPost = (rt, rn, off) =>
  u32(0xf8400400 | (((off & 0x1ff) << 12)) | ((rn & 31) << 5) | (rt & 31));

/** ADRP Xd, <page> (target is an absolute vaddr; pc is the instruction's) */
export const adrp = (rd, target, pc) => {
  const pagePc = pc & ~0xfff;
  const pageTarget = target & ~0xfff;
  const pages = (pageTarget - pagePc) >> 12;
  const immlo = pages & 3;
  const immhi = (pages >> 2) & 0x7ffff;
  return u32(0x90000000 | (immlo << 29) | (immhi << 5) | (rd & 31));
};

/** CBZ Xt, <label> (imm19 patched later) */
export const cbz = (rt, imm19 = 0) => u32(0xb4000000 | ((imm19 & 0x7ffff) << 5) | (rt & 31));
/** CBNZ Xt, <label> */
export const cbnz = (rt, imm19 = 0) => u32(0xb5000000 | ((imm19 & 0x7ffff) << 5) | (rt & 31));
/** B <label> */
export const b = (imm26 = 0) => u32(0x14000000 | (imm26 & 0x3ffffff));
/** BL <label> */
export const bl = (imm26 = 0) => u32(0x94000000 | (imm26 & 0x3ffffff));
/** B.cond <label> */
export const bcond = (cond, imm19 = 0) =>
  u32(0x54000000 | ((imm19 & 0x7ffff) << 5) | (cond & 0xf));

/**
 * Two-pass assembler. Words are emitted in order; labels record a word index;
 * branches and address fixups are patched in finalize().
 */
export class Asm {
  /** @param {number} base absolute virtual address of word 0 */
  constructor(base) {
    this.base = base;
    /** @type {number[]} */
    this.words = [];
    /** @type {Map<string, number>} */
    this.labels = new Map();
    /** @type {{type: string, at: number, label?: string, cond?: number, target?: number}[]} */
    this.fixups = [];
  }

  /** @param {number} word */
  emit(word) {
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

  /**
   * Splice `n` zero words at word index `at` and shift every label/fixup that
   * sits at or after it. Used for prologue patches that need more words than
   * the placeholder reserved (chunked frame establishment).
   * @param {number} at @param {number} n
   */
  insert(at, n) {
    if (n <= 0) return;
    this.words.splice(at, 0, ...new Array(n).fill(0));
    for (const [name, w] of [...this.labels]) {
      if (w >= at) this.labels.set(name, w + n);
    }
    for (const f of this.fixups) {
      if (f.at >= at) f.at += n;
    }
  }

  /** Current PC. */
  pc() {
    return this.base + this.words.length * 4;
  }

  /** MOVZ/MOVK a full 64-bit constant. */
  movImm(rd, value) {
    const v = BigInt.asUintN(64, BigInt(value));
    const chunks = [0, 1, 2, 3].map((i) => Number((v >> BigInt(i * 16)) & 0xffffn));
    let first = 0;
    while (first < 3 && chunks[first] === 0) first++;
    this.emit(movz(rd, chunks[first], first));
    for (let i = 0; i < 4; i++) {
      if (i === first || chunks[i] === 0) continue;
      this.emit(movk(rd, chunks[i], i));
    }
  }

  /** ADRP+ADD Xd, absolute target address. */
  addr(rd, target) {
    if (typeof target === 'string') {
      // Label-based address: emit placeholders and record fixups
      const at = this.words.length;
      this.emit(adrp(rd, 0, this.base + at * 4));
      this.emit(addImm(rd, rd, 0));
      this.fixups.push({ type: 'addr', at: at, rd, label: target });
    } else {
      // Numeric address: emit placeholders and record a fixup keyed on the
      // concrete address, so a later word-splice (chunked frame) still ends
      // with a consistent PC-relative patch below.
      const at = this.words.length;
      this.emit(adrp(rd, 0, this.base + at * 4));
      this.emit(addImm(rd, rd, target & 0xfff));
      this.fixups.push({ type: 'addrnum', at, rd, address: target });
    }
  }

  b(label) { const at = this.emit(b()); this.fixups.push({ type: 'b', at, label }); }
  bl(label) { const at = this.emit(bl()); this.fixups.push({ type: 'bl', at, label }); }
  bcond(cond, label) { const at = this.emit(bcond(cond)); this.fixups.push({ type: 'bcond', at, label, cond }); }
  cbz(rt, label) { const at = this.emit(cbz(rt)); this.fixups.push({ type: 'cbz', at, label }); }
  cbnz(rt, label) { const at = this.emit(cbnz(rt)); this.fixups.push({ type: 'cbnz', at, label }); }

  /** Materialise the instruction stream without resolving fixups. */
  toBuffer() {
    const buf = Buffer.allocUnsafe(this.words.length * 4);
    for (let i = 0; i < this.words.length; i++) buf.writeUInt32LE(this.words[i], i * 4);
    return buf;
  }

  /** Resolve all fixups and return the text buffer. */
  finalize() {
    for (const f of this.fixups) {
      const target = f.type === 'addrnum' ? undefined : this.labels.get(f.label);
      if (f.type === 'addrnum') {
        // Numeric absolute address: ADRP+ADD pair patches identically to the
        // label case, only with the address given directly.
        const pc = this.base + f.at * 4;
        const absTarget = f.address;
        const pageOff = absTarget & 0xfff;
        const pagePc = pc & ~0xfff;
        const pageTarget = absTarget & ~0xfff;
        const pages = (pageTarget - pagePc) >> 12;
        const immlo = pages & 3;
        const immhi = (pages >> 2) & 0x7ffff;
        this.words[f.at] = u32(
          (this.words[f.at] & ~(0x7ffff << 5 | 3 << 29)) | (immlo << 29) | (immhi << 5));
        this.words[f.at + 1] = u32(
          (this.words[f.at + 1] & ~(0xfff << 10)) | ((pageOff & 0xfff) << 10));
        continue;
      }
      if (target === undefined) throw new Error(`undefined label ${f.label}`);
      const delta = target - f.at;
      if (f.type === 'b' || f.type === 'bl') {
        if (delta < -(1 << 25) || delta >= 1 << 25) throw new Error(`branch out of range: ${f.label}`);
        this.words[f.at] = u32((this.words[f.at] & ~0x3ffffff) | (delta & 0x3ffffff));
      } else if (f.type === 'bcond' || f.type === 'cbz' || f.type === 'cbnz') {
        if (delta < -(1 << 18) || delta >= 1 << 18) throw new Error(`cond branch out of range: ${f.label}`);
        this.words[f.at] = u32((this.words[f.at] & ~(0x7ffff << 5)) | ((delta & 0x7ffff) << 5));
      } else if (f.type === 'addr') {
        // Patch ADRP+ADD pair for absolute address
        const pc = this.base + f.at * 4;
        const absTarget = this.base + target * 4;  // target is a word offset
        const pageOff = absTarget & 0xfff;
        const pagePc = pc & ~0xfff;
        const pageTarget = absTarget & ~0xfff;
        const pages = (pageTarget - pagePc) >> 12;
        const immlo = pages & 3;
        const immhi = (pages >> 2) & 0x7ffff;
        // Patch ADRP: immlo at bits [30:29], immhi at bits [23:5]
        this.words[f.at] = u32(
          (this.words[f.at] & ~(0x7ffff << 5 | 3 << 29)) |
          (immlo << 29) |
          (immhi << 5)
        );
        // Patch ADD: immediate is the low 12 bits of target
        this.words[f.at + 1] = u32((this.words[f.at + 1] & ~(0xfff << 10)) | ((pageOff & 0xfff) << 10));
      }
    }
    const buf = Buffer.allocUnsafe(this.words.length * 4);
    for (let i = 0; i < this.words.length; i++) buf.writeUInt32LE(this.words[i], i * 4);
    return buf;
  }
}
