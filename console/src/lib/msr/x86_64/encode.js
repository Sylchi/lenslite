/**
 * x86_64 instruction encoder and two-pass assembler.
 *
 * This is the x86_64 counterpart of lib/a64/encode.js. It exposes the same
 * small instruction vocabulary the code generator is written against, so the
 * AST lowering can stay shared: registers are still numbered 0..31 in the
 * source model and are mapped onto x86_64 registers here.
 *
 * The assembler keeps every instruction on a 4-byte cell boundary, which is
 * what the code generator relies on (labels, frame patching and vtable entries
 * are all expressed in word indices).
 */

import { readSystemText } from '../platform/env.js';
import { debug, flag } from '../debug.js';

/** Cached once so the emit() hot path does not re-read the switch table per byte. */
const TRACE_ZERO = debug('TRACE_ZERO');

/** Condition codes (AArch64 numbering, kept for source compatibility). */
export const COND = Object.freeze({
  EQ: 0x0, NE: 0x1, CS: 0x2, CC: 0x3,
  MI: 0x4, PL: 0x5, VS: 0x6, VC: 0x7,
  HI: 0x8, LS: 0x9, GE: 0xa, LT: 0xb,
  GT: 0xc, LE: 0xd, AL: 0xe, NV: 0xf,
});

// Source register number -> x86_64 register number.
//   0..7   : rax rcx rdx rbx rsi rdi r8 r9
//   8..15  : r13 r11 r10 r12 r14 r15 r13 r12   (scratch/transient)
//   19,20  : r12 r13                            (callee-saved by our codegen)
//   27,28  : r14 r15                            (handler stack / exception)
//   29,31  : rbp rsp
const PHYS = new Uint8Array(32);
const setp = (src, dst) => { PHYS[src] = dst; };
setp(0, 0); setp(1, 1); setp(2, 2); setp(3, 3);
setp(4, 6); setp(5, 7); setp(6, 8); setp(7, 9);
setp(8, 13); setp(9, 11); setp(10, 10); setp(11, 12);
setp(12, 14); setp(13, 15); setp(14, 13); setp(15, 12);
setp(19, 12); setp(20, 13);
setp(27, 14); setp(28, 15);
setp(29, 5); setp(30, 0); setp(31, 4);

/** @param {number} n */
const preg = (n) => PHYS[n & 31];

const RAX = 0, R11 = 11, R8 = 8;

/** True if the previous comparison was a floating-point compare. */
let LAST_FP = false;

/**
 * Instructions are emitted as dense byte arrays. The assembler appends them
 * back to back, so an instruction may straddle any former 4-byte boundary;
 * labels and fixups record byte offsets. (Padding each instruction to a 4-byte
 * boundary used to insert a NOP after every instruction whose encoding was not
 * a multiple of four, which cost ~40% of the instructions in hot functions.)
 */
export function pack(bytes) {
  return bytes;
}

const rex = (w, r, x, b) => 0x40 | (w ? 8 : 0) | (r ? 4 : 0) | (x ? 2 : 0) | (b ? 1 : 0);
const modrm = (mod, reg, rm) => ((mod & 3) << 6) | ((reg & 7) << 3) | (rm & 7);
const sib = (scale, index, base) => ((scale & 3) << 6) | ((index & 7) << 3) | (base & 7);

/** [base + disp] operand bytes (without REX). */
function memOperand(out, base, disp) {
  const b = base & 7;
  const needsSib = b === 4; // rsp / r12
  let mod;
  if (disp === 0 && b !== 5) mod = 0;
  else if (disp >= -128 && disp <= 127) mod = 1;
  else mod = 2;
  out.push(modrm(mod, 0, b)); // reg field patched by caller layout
  if (needsSib) out.push(0x24); // scale=0, index=none, base=rsp
  if (mod === 1) out.push(disp & 0xff);
  else if (mod === 2) out.push(disp & 0xff, (disp >> 8) & 0xff, (disp >> 16) & 0xff, (disp >>> 24) & 0xff);
  return { mod, needsSib, b };
}

/**
 * Emit an instruction with a memory operand.
 * @param {number[]} opcode bytes after REX (may be one or two opcodes)
 * @param {number} reg register field (source or destination)
 * @param {number} base physical base register
 * @param {number} disp displacement
 * @param {{w?: boolean, prefix?: number[]}} [opts]
 */
function memInsn(opcode, reg, base, disp, opts = {}) {
  const w = opts.w !== false;
  const prefix = opts.prefix || [];
  const b = base & 7;
  const bb = base >= 8;
  const rr = reg >= 8;
  const out = [];
  for (const p of prefix) out.push(p);
  // A REX prefix is required for 64-bit operands, for the extended registers,
  // and for byte operations that address spl/bpl/sil/dil (reg 4..7).
  if (w || rr || bb || (opts.byteReg && (reg & 7) >= 4)) out.push(rex(w, rr, false, bb));
  for (const o of opcode) out.push(o);
  const start = out.length;
  const info = memOperand(out, base, disp);
  // patch the reg field into the modrm byte written by memOperand
  out[start] = modrm(info.mod, reg & 7, info.b);
  return out;
}

/** Reg-reg instruction: rd = rd op rs (opcode is the r/m,r form). */
function regReg(opcode, rd, rs) {
  const d = rd & 15, s = rs & 15;
  return [rex(true, s >= 8, false, d >= 8), ...opcode, modrm(3, s & 7, d & 7)];
}

function movRegBytes(rd, rs) {
  const d = rd & 15, s = rs & 15;
  if (d === s) return [];
  return [rex(true, s >= 8, false, d >= 8), 0x89, modrm(3, s & 7, d & 7)];
}

function movImmBytes(rd, value) {
  const d = rd & 15;
  const v = BigInt.asUintN(64, BigInt(value));
  if (v <= 0xffffffffn) {
    // mov r32, imm32 (zero-extends)
    const out = [];
    if (d >= 8) out.push(0x41);
    out.push(0xb8 + (d & 7));
    out.push(Number(v & 0xffn), Number((v >> 8n) & 0xffn), Number((v >> 16n) & 0xffn), Number((v >> 24n) & 0xffn));
    return out;
  }
  // movabs r64, imm64
  const out = [rex(true, false, false, d >= 8), 0xb8 + (d & 7)];
  for (let i = 0; i < 8; i++) out.push(Number((v >> BigInt(i * 8)) & 0xffn));
  return out;
}

const imm32 = (v) => [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff];

/** MOVZ Xd, #imm16, LSL #(16*hw). */
export const movz = (rd, imm16, hw = 0) => pack(movImmBytes(preg(rd), BigInt(imm16 & 0xffff) << BigInt(hw * 16)));

/** MOVK Xd, #imm16, LSL #(16*hw). */
export const movk = (rd, imm16, hw = 0) => {
  const dst = preg(rd);
  const scratch = dst === R11 ? 10 : R11;
  const val = BigInt(imm16 & 0xffff) << BigInt(hw * 16);
  return pack([...movImmBytes(scratch, val), ...regReg([0x09], dst, scratch)]);
};

/** ADD Xd, Xn, #imm (LEA). */
export const addImm = (rd, rn, imm) => {
  const d = preg(rd), b = preg(rn);
  const out = [];
  const info = memOperand(out, b, imm);
  // rex + lea + modrm
  const head = [rex(true, d >= 8, false, b >= 8), 0x8d];
  out.unshift(...head);
  const mi = 2;
  out[mi] = modrm(info.mod, d & 7, info.b);
  return pack(out);
};

/** LEA Xd, [Xn + Xm*2^scale] (scale 0..3). */
export const leaScaled = (rd, base, index, scale) => {
  const d = preg(rd), b = preg(base), i = preg(index);
  // A SIB base of rbp/r13 cannot use mod=00 (that form means disp32), so add
  // an explicit zero displacement byte.
  const mod = (b & 7) === 5 ? 1 : 0;
  const out = [rex(true, i >= 8, false, b >= 8), 0x8d,
    modrm(mod, d & 7, 4), sib(scale, i & 7, b & 7)];
  if (mod === 1) out.push(0);
  return pack(out);
};

/**
 * Narrow `rd` to `bits` (8/16/32) in place, zero- or sign-extending to 64 bits.
 * Returns null for widths with no single-instruction form.
 * @param {number} rd @param {number} bits @param {boolean} unsigned
 */
export const truncReg = (rd, bits, unsigned) => {
  const d = preg(rd);
  if (bits === 32) {
    // `mov r32, r32` zeroes the upper half; `movsxd` sign-extends.
    if (unsigned) return pack([rex(false, d >= 8, false, d >= 8), 0x89, modrm(3, d & 7, d & 7)]);
    return pack([rex(true, d >= 8, false, d >= 8), 0x63, modrm(3, d & 7, d & 7)]);
  }
  if (bits === 16) {
    return pack([rex(true, d >= 8, false, d >= 8), 0x0f,
      unsigned ? 0xb7 : 0xbf, modrm(3, d & 7, d & 7)]);
  }
  if (bits === 8) {
    return pack([rex(true, d >= 8, false, d >= 8), 0x0f,
      unsigned ? 0xb6 : 0xbe, modrm(3, d & 7, d & 7)]);
  }
  return null;
};

/** SUB Xd, Xn, #imm (always the 8-byte imm32 form, so frame patching is stable). */
export const subImm = (rd, rn, imm) => {
  const d = preg(rd), b = preg(rn);
  const out = [...movRegBytes(d, b)];
  out.push(rex(true, false, false, d >= 8), 0x81, modrm(3, 5, d & 7), ...imm32(imm | 0));
  return pack(out);
};

/** ADD Xd, Xn, Xm */
const commutative = (opcode, rd, rn, rm) => {
  const d = preg(rd), n = preg(rn), m = preg(rm);
  // `rd = rn op rm` is normally move + in-place op. When rd and rm alias, the
  // move would destroy one operand; the value is already in place, so skip it
  // and combine rd with the other operand.
  if (d === m) return pack(regReg([opcode], d, n));
  return pack([...movRegBytes(d, n), ...regReg([opcode], d, m)]);
};
export const addReg = (rd, rn, rm) => commutative(0x01, rd, rn, rm);
/** SUB Xd, Xn, Xm */
export const subReg = (rd, rn, rm) => pack([...movRegBytes(preg(rd), preg(rn)), ...regReg([0x29], preg(rd), preg(rm))]);
/** AND Xd, Xn, Xm */
export const andReg = (rd, rn, rm) => commutative(0x21, rd, rn, rm);
/** ORR Xd, Xn, Xm */
export const orrReg = (rd, rn, rm) => commutative(0x09, rd, rn, rm);
/** EOR Xd, Xn, Xm */
export const eorReg = (rd, rn, rm) => commutative(0x31, rd, rn, rm);

/**
 * ROR r/m32, imm8 (or ROR r/m64 when `bits` is 64). The CPU masks the count
 * to the operand size, so callers pass a count already in 1..bits-1. A 32-bit
 * rotate zero-extends the destination, which is exactly the C `unsigned int`
 * canonical form.
 * @param {number} rd @param {number} imm @param {number} [bits=32]
 */
export const rorImm = (rd, imm, bits = 32) => {
  const d = preg(rd);
  const w = bits === 64;
  const out = [];
  if (w || d >= 8) out.push(rex(w, false, false, d >= 8));
  out.push(0xc1, modrm(3, 1, d & 7), imm & 0xff);
  return pack(out);
};

/**
 * SHL/SHR/SAR r/m64, imm8 (C1 /4, /5, /7 ib). `bits=32` selects the 32-bit
 * operand size, which also zero-extends the destination.
 */
function shiftImm(rd, ext, imm, bits) {
  const d = preg(rd);
  const w = bits === 64;
  const out = [];
  if (w || d >= 8) out.push(rex(w, false, false, d >= 8));
  out.push(0xc1, modrm(3, ext, d & 7), imm & 0xff);
  return pack(out);
}
/** SHL r/m, imm8 */
export const shlImm = (rd, imm, bits = 64) => shiftImm(rd, 4, imm, bits);
/** SHR r/m, imm8 (logical) */
export const shrImm = (rd, imm, bits = 64) => shiftImm(rd, 5, imm, bits);
/** SAR r/m, imm8 (arithmetic) */
export const sarImm = (rd, imm, bits = 64) => shiftImm(rd, 7, imm, bits);

// --- 32-bit register forms (w32) -------------------------------------------
// Without REX.W the operation writes only the destination's low 32 bits and
// zeroes the rest, so an unsigned 32-bit C result is canonical right after the
// op and the explicit zero-extension trunc disappears.

function regReg32(opcode, rd, rs) {
  const d = rd & 15, s = rs & 15;
  const out = [];
  if (s >= 8 || d >= 8) out.push(rex(false, s >= 8, false, d >= 8));
  out.push(...opcode, modrm(3, s & 7, d & 7));
  return out;
}

function movRegBytes32(rd, rs) {
  const d = rd & 15, s = rs & 15;
  if (d === s) return [];
  const out = [];
  if (s >= 8 || d >= 8) out.push(rex(false, s >= 8, false, d >= 8));
  out.push(0x89, modrm(3, s & 7, d & 7));
  return out;
}

const commutative32 = (opcode, rd, rn, rm) => {
  const d = preg(rd), n = preg(rn), m = preg(rm);
  if (d === m) return pack(regReg32([opcode], d, n));
  return pack([...movRegBytes32(d, n), ...regReg32([opcode], d, m)]);
};

/** ADD r32, r32 */
export const addReg32 = (rd, rn, rm) => commutative32(0x01, rd, rn, rm);
/** SUB r32, r32 */
export const subReg32 = (rd, rn, rm) => pack([...movRegBytes32(preg(rd), preg(rn)), ...regReg32([0x29], preg(rd), preg(rm))]);
/** AND r32, r32 */
export const andReg32 = (rd, rn, rm) => commutative32(0x21, rd, rn, rm);
/** OR r32, r32 */
export const orrReg32 = (rd, rn, rm) => commutative32(0x09, rd, rn, rm);
/** XOR r32, r32 */
export const eorReg32 = (rd, rn, rm) => pack([...movRegBytes32(preg(rd), preg(rn)), ...regReg32([0x31], preg(rd), preg(rm))]);
/** SHL r/m32, cl */
export const lslv32 = (rd, rn) => {
  const d = preg(rd);
  return pack([...movRegBytes32(d, preg(rn)), ...(d >= 8 ? [rex(false, false, false, true)] : []), 0xd3, modrm(3, 4, d & 7)]);
};
/** SHR r/m32, cl */
export const lsrv32 = (rd, rn) => {
  const d = preg(rd);
  return pack([...movRegBytes32(d, preg(rn)), ...(d >= 8 ? [rex(false, false, false, true)] : []), 0xd3, modrm(3, 5, d & 7)]);
};
/** SAR r/m32, cl */
export const asrv32 = (rd, rn) => {
  const d = preg(rd);
  return pack([...movRegBytes32(d, preg(rn)), ...(d >= 8 ? [rex(false, false, false, true)] : []), 0xd3, modrm(3, 7, d & 7)]);
};
/** IMUL r32, r/m32 */
export const mul32 = (rd, rn, rm) => {
  const d = preg(rd), n = preg(rn), m = preg(rm);
  const out = [...movRegBytes32(d, n)];
  if (d >= 8 || m >= 8) out.push(rex(false, m >= 8, false, d >= 8));
  out.push(0x0f, 0xaf, modrm(3, d & 7, m & 7));
  return pack(out);
};

/** LSLV Xd, Xn, Xm (shift count comes from x1 = cl). */
export const lslv = (rd, rn, rm) => {
  const d = preg(rd);
  return pack([...movRegBytes(d, preg(rn)), rex(true, false, false, d >= 8), 0xd3, modrm(3, 4, d & 7)]);
};
/** LSRV Xd, Xn, Xm */
export const lsrv = (rd, rn, rm) => {
  const d = preg(rd);
  return pack([...movRegBytes(d, preg(rn)), rex(true, false, false, d >= 8), 0xd3, modrm(3, 5, d & 7)]);
};
/** ASRV Xd, Xn, Xm */
export const asrv = (rd, rn, rm) => {
  const d = preg(rd);
  return pack([...movRegBytes(d, preg(rn)), rex(true, false, false, d >= 8), 0xd3, modrm(3, 7, d & 7)]);
};

/** MUL Xd, Xn, Xm */
export const mul = (rd, rn, rm) => {
  const d = preg(rd), n = preg(rn), m = preg(rm);
  return pack([...movRegBytes(d, n), rex(true, d >= 8, false, m >= 8), 0x0f, 0xaf, modrm(3, d & 7, m & 7)]);
};

const RDX = 2;

/** Push/pop a physical 64-bit register. */
const pushReg = (r) => (r >= 8 ? [0x41, 0x50 | (r & 7)] : [0x50 | (r & 7)]);
const popReg = (r) => (r >= 8 ? [0x41, 0x58 | (r & 7)] : [0x58 | (r & 7)]);

/**
 * Emit a divide. AArch64 `sdiv`/`udiv` only write rd, but x86's idiv/div
 * implicitly use rax and rdx and can also clobber the register holding the
 * divisor. Preserve every source register the caller may still be holding by
 * spilling rax/rdx and using r11/r8 as private scratch, then writing rd last.
 */
function divide(rd, rn, rm, signed) {
  const d = preg(rd), n = preg(rn), m = preg(rm);
  const out = [];
  out.push(...pushReg(RAX), ...pushReg(RDX), ...pushReg(R11), ...pushReg(R8));
  // Stage both operands through the stack so neither read is clobbered,
  // regardless of which physical registers hold them.
  out.push(...pushReg(n));
  out.push(...pushReg(m));
  out.push(...popReg(R8));                             // divisor
  out.push(...popReg(RAX));                            // dividend
  if (signed) out.push(0x48, 0x99);                    // cqo
  else out.push(0x48, 0x31, 0xd2);                     // xor rdx, rdx
  out.push(rex(true, false, false, R8 >= 8), 0xf7, modrm(3, signed ? 7 : 6, R8 & 7));
  // Quotient is in rax. Restore the other registers, then write rd.
  out.push(...popReg(R8), ...popReg(R11), ...popReg(RDX));
  if (d === RAX) {
    out.push(0x48, 0x83, 0xc4, 0x08);                  // add rsp, 8 (drop saved rax)
  } else {
    out.push(...movRegBytes(d, RAX));
    out.push(...popReg(RAX));
  }
  return pack(out);
}

/** Signed divide: quotient in rd. */
export const sdiv = (rd, rn, rm) => divide(rd, rn, rm, true);

/** Unsigned divide: quotient in rd. */
export const udiv = (rd, rn, rm) => divide(rd, rn, rm, false);

/** Bit-scan forward: rd = index of lowest set bit in rs (undefined at 0). */
export const ctz = (rd, rs) => {
  const d = preg(rd), s = preg(rs);
  return pack([rex(true, d >= 8, false, s >= 8), 0x0f, 0xbc, modrm(3, d & 7, s & 7)]);
};

/** Bit-scan reverse: rd = index of highest set bit in rs (undefined at 0). */
export const clz = (rd, rs) => {
  const d = preg(rd), s = preg(rs);
  return pack([rex(true, d >= 8, false, s >= 8), 0x0f, 0xbd, modrm(3, d & 7, s & 7)]);
};

/** Population count: rd = number of set bits in rs. */
export const popcount = (rd, rs) => {
  const d = preg(rd), s = preg(rs);
  return pack([0xf3, rex(true, d >= 8, false, s >= 8), 0x0f, 0xb8,
    modrm(3, d & 7, s & 7)]);
};

/** Byte-swap a 64-bit register (bswap r64). */
export const bswap64 = (rd) => {
  const d = preg(rd);
  return pack([rex(true, false, false, d >= 8), 0x0f, 0xc8 + (d & 7)]);
};

/** MSUB Xd, Xn, Xm, Xa => Xd = Xa - Xn * Xm */
export const msub = (rd, rn, rm, ra) => {
  const d = preg(rd), n = preg(rn), m = preg(rm), a = preg(ra);
  const out = [];
  // imul needs a scratch register. Every source register may still be live, so
  // spill rax/rdx/r11/r8 and stage the operands through the stack; this mirrors
  // AArch64 msub, which only writes rd.
  out.push(...pushReg(RAX), ...pushReg(RDX), ...pushReg(R11), ...pushReg(R8));
  out.push(...pushReg(n));
  out.push(...pushReg(m));
  out.push(...pushReg(a));
  out.push(...popReg(R11));                            // a
  out.push(...popReg(RDX));                            // m
  out.push(...popReg(R8));                             // n
  out.push(rex(true, R8 >= 8, false, RDX >= 8), 0x0f, 0xaf, modrm(3, R8 & 7, RDX & 7)); // imul r8, rdx
  out.push(...movRegBytes(RAX, R11));
  out.push(...regReg([0x29], RAX, R8));                // rax = a - n*m
  out.push(...popReg(R8), ...popReg(R11), ...popReg(RDX));
  if (d === RAX) {
    out.push(0x48, 0x83, 0xc4, 0x08);                  // add rsp, 8 (drop saved rax)
  } else {
    out.push(...movRegBytes(d, RAX));
    out.push(...popReg(RAX));
  }
  return pack(out);
};

/** CMP Xn, Xm */
export const cmpReg = (rn, rm) => {
  LAST_FP = false;
  return pack(regReg([0x39], preg(rn), preg(rm)));
};
/** CMP Xn, #imm32 */
export const cmpImm = (rn, imm) => {
  LAST_FP = false;
  const d = preg(rn);
  return pack([rex(true, false, false, d >= 8), 0x81, modrm(3, 7, d & 7), ...imm32(imm | 0)]);
};

/** NEG Xd, Xm */
export const neg = (rd, rm) => {
  const d = preg(rd), m = preg(rm);
  return pack([...movRegBytes(d, m), rex(true, false, false, d >= 8), 0xf7, modrm(3, 3, d & 7)]);
};

/** MOV Xd, Xm */
export const movReg = (rd, rm) => pack(movRegBytes(preg(rd), preg(rm)));

// --- scalar floating point (double) ---------------------------------------
// Source D registers are mapped to xmm registers with the same number.

const xmm = (n) => n & 15;
const sseRR = (prefix, opcode, rd, rm) => {
  const r = xmm(rd), m = xmm(rm);
  const out = [prefix];
  if (r >= 8 || m >= 8) out.push(rex(false, r >= 8, false, m >= 8));
  out.push(0x0f, opcode, modrm(3, r & 7, m & 7));
  return out;
};

/** FMOV Dd, Xn (general -> double bits) */
export const fmovFromGpr = (rd, rn) => {
  const g = preg(rn);
  return pack([0x66, rex(true, xmm(rd) >= 8, false, g >= 8), 0x0f, 0x6e, modrm(3, xmm(rd) & 7, g & 7)]);
};
/** FMOV Xd, Dn (double bits -> general) */
export const fmovToGpr = (rd, rn) => {
  const g = preg(rd);
  return pack([0x66, rex(true, xmm(rn) >= 8, false, g >= 8), 0x0f, 0x7e, modrm(3, xmm(rn) & 7, g & 7)]);
};
/** FADD Dd, Dn, Dm */
export const fadd = (rd, rn, rm) => pack([...movsd(xmm(rd), xmm(rn)), ...sseRR(0xf2, 0x58, rd, rm)]);
/** FSUB Dd, Dn, Dm */
export const fsub = (rd, rn, rm) => pack([...movsd(xmm(rd), xmm(rn)), ...sseRR(0xf2, 0x5c, rd, rm)]);
/** FMUL Dd, Dn, Dm */
export const fmul = (rd, rn, rm) => pack([...movsd(xmm(rd), xmm(rn)), ...sseRR(0xf2, 0x59, rd, rm)]);
/** FDIV Dd, Dn, Dm */
export const fdiv = (rd, rn, rm) => pack([...movsd(xmm(rd), xmm(rn)), ...sseRR(0xf2, 0x5e, rd, rm)]);
/** SQRTSD Dd, Dn */
export const sqrtsd = (rd, rn) => pack(sseRR(0xf2, 0x51, rd, rn));
/** FCMP Dn, Dm */
export const fcmp = (rn, rm) => {
  LAST_FP = true;
  return pack(sseRR(0x66, 0x2e, rn, rm));
};
/** SCVTF Dd, Xn */
export const scvtf = (rd, rn) => {
  const g = preg(rn);
  return pack([0xf2, rex(true, xmm(rd) >= 8, false, g >= 8), 0x0f, 0x2a, modrm(3, xmm(rd) & 7, g & 7)]);
};
/** FCVTZS Xd, Dn */
export const fcvtzs = (rd, rn) => {
  const g = preg(rd);
  return pack([0xf2, rex(true, g >= 8, false, xmm(rn) >= 8), 0x0f, 0x2c, modrm(3, g & 7, xmm(rn) & 7)]);
};
/**
 * ROUNDSD Dd, Dn, imm8 (SSE4.1): round to nearest-even (0), floor (1),
 * ceil (2) or toward zero (3).
 */
export const roundsd = (rd, rn, mode) => {
  const d = xmm(rd), s = xmm(rn);
  const out = [0x66];
  if (d >= 8 || s >= 8) out.push(rex(false, d >= 8, false, s >= 8));
  out.push(0x0f, 0x3a, 0x0b, modrm(3, d & 7, s & 7), mode & 3);
  return pack(out);
};

// --- x87 floating point ---------------------------------------------------
// The transcendental routines (exp/log/pow/trig) use the x87 unit because it
// implements them in hardware; everything else stays in SSE.

/** FLD m64: push the double at [base + disp]. */
export const fldD = (base, disp) =>
  pack(memInsn([0xdd], 0, preg(base), disp, { w: false }));
/** FSTP m64: pop the top of the x87 stack into [base + disp]. */
export const fstpD = (base, disp) =>
  pack(memInsn([0xdd], 3, preg(base), disp, { w: false }));
export const fld1 = () => pack([0xd9, 0xe8]);
export const fldz = () => pack([0xd9, 0xee]);
export const fldln2 = () => pack([0xd9, 0xed]);
export const fldlg2 = () => pack([0xd9, 0xec]);
export const fldl2e = () => pack([0xd9, 0xea]);
export const fsin = () => pack([0xd9, 0xfe]);
export const fcos = () => pack([0xd9, 0xff]);
export const fptan = () => pack([0xd9, 0xf2]);
export const fpatan = () => pack([0xd9, 0xf3]);
export const f2xm1 = () => pack([0xd9, 0xf0]);
export const fyl2x = () => pack([0xd9, 0xf1]);
export const fsqrt = () => pack([0xd9, 0xfa]);
export const frndint = () => pack([0xd9, 0xfc]);
export const fscale = () => pack([0xd9, 0xfd]);
export const fprem = () => pack([0xd9, 0xf8]);
export const fabs = () => pack([0xd9, 0xe1]);
export const fchs = () => pack([0xd9, 0xe0]);
export const fxch = () => pack([0xd9, 0xc9]);
/** FADD/FMUL/... with the x87 stack, popping the source. */
export const faddp = () => pack([0xde, 0xc1]);
export const fmulp = () => pack([0xde, 0xc9]);
export const fsubp = () => pack([0xde, 0xe9]);
/** FSUBRP ST(1), ST(0): ST(1) = ST(0) - ST(1), pop. */
export const fsubrp = () => pack([0xde, 0xe1]);
/** ST(0) = ST(0) - ST(1), no pop. */
export const fsubX87 = () => pack([0xd8, 0xe1]);
/** Pop ST(0). */
export const fstp0 = () => pack([0xdd, 0xd8]);
/** FSTP ST(1): ST(1) = ST(0), then pop (the new ST(0) is the old ST(1)). */
export const fstp1 = () => pack([0xdd, 0xd9]);
export const fnstswAx = () => pack([0xdf, 0xe0]);

/** FNEG Dd, Dn */
export const fneg = (rd, rn) => {
  const d = xmm(rd);
  const src = xmm(rn);
  const scratch = R11;
  const out = [...movsd(d, src)];
  out.push(...movImmBytes(scratch, 0x8000000000000000n));
  out.push(0x66, 0x49, 0x0f, 0x6e, modrm(3, 7, scratch & 7)); // movq xmm7, r11
  out.push(0x66, ...(d >= 8 ? [rex(false, true, false, false)] : []), 0x0f, 0x57, modrm(3, d & 7, 7)); // xorpd
  return pack(out);
};

function movsd(d, s) {
  if (d === s) return [];
  return [0xf2, ...(d >= 8 || s >= 8 ? [rex(false, d >= 8, false, s >= 8)] : []), 0x0f, 0x10, modrm(3, d & 7, s & 7)];
}

/** RET */
export const ret = () => pack([0xc3]);
/** PUSH r64 (single-byte encoding; REX.B extends to r8-r15). */
export const push64 = (rn) => {
  const p = preg(rn);
  return pack(p >= 8 ? [0x41, 0x50 + (p & 7)] : [0x50 + p]);
};
/** POP r64 (single-byte encoding; REX.B extends to r8-r15). */
export const pop64 = (rn) => {
  const p = preg(rn);
  return pack(p >= 8 ? [0x41, 0x58 + (p & 7)] : [0x58 + p]);
};
/** BR Xn (jmp reg) */
export const br = (rn) => pack([...(preg(rn) >= 8 ? [0x41] : []), 0xff, modrm(3, 4, preg(rn) & 7)]);
/** CALL Xn (indirect call) */
export const callReg = (rn) => pack([...(preg(rn) >= 8 ? [0x41] : []), 0xff, modrm(3, 2, preg(rn) & 7)]);
/** SVC #0 -> syscall */
export const svc = () => pack([0x0f, 0x05]);

/** LDR Xt, [Xn, #off] */
export const ldr = (rt, rn, off) => pack(memInsn([0x8b], preg(rt), preg(rn), off));
/** STR Xt, [Xn, #off] */
export const str = (rt, rn, off) => pack(memInsn([0x89], preg(rt), preg(rn), off));
/** LDRB Wt, [Xn, #off] */
export const ldrb = (rt, rn, off) => pack(memInsn([0x0f, 0xb6], preg(rt), preg(rn), off, { w: false }));
/** MOVZX Wt, word [Xn, #off] — zero-extend 16-bit load */
export const ldrh = (rt, rn, off) => pack(memInsn([0x0f, 0xb7], preg(rt), preg(rn), off, { w: false }));
/** MOVSX Wt, word [Xn, #off] — sign-extend 16-bit load */
export const ldrsh = (rt, rn, off) => pack(memInsn([0x0f, 0xbf], preg(rt), preg(rn), off, { w: false }));
/** MOV word [Xn, #off], r16 — 16-bit store */
export const strh = (rt, rn, off) =>
  pack(memInsn([0x89], preg(rt), preg(rn), off, { w: false, prefix: [0x66] }));
/** MOV r32, m32 — zero-extend 32-bit load (no REX.W) */
export const ldr32 = (rt, rn, off) => pack(memInsn([0x8b], preg(rt), preg(rn), off, { w: false }));
/** MOV m32, r32 — 32-bit store (no REX.W) */
export const str32 = (rt, rn, off) => pack(memInsn([0x89], preg(rt), preg(rn), off, { w: false }));
/** STRB Wt, [Xn, #off] (rt==31 writes a zero byte) */
export const strb = (rt, rn, off) => {
  if ((rt & 31) === 31) {
    // C6 /0 ib with imm8 = 0
    return pack([...memInsn([0xc6], 0, preg(rn), off, { w: false }), 0x00]);
  }
  return pack(memInsn([0x88], preg(rt), preg(rn), off, { w: false, byteReg: true }));
};

/** LDUR Xt, [Xn, #simm] */
export const ldur = (rt, rn, off) => pack(memInsn([0x8b], preg(rt), preg(rn), off));
/** STUR Xt, [Xn, #simm] */
export const stur = (rt, rn, off) => pack(memInsn([0x89], preg(rt), preg(rn), off));

/** STP Xa, Xb, [Xn, #off] */
export const stp = (ra, rb, rn, off) => pack([...memInsn([0x89], preg(ra), preg(rn), off), ...memInsn([0x89], preg(rb), preg(rn), off + 8)]);

/** STP Xa, Xb, [Xn, #off]! (rsp form: reserve a pair, then store both). */
export const stpPre = (ra, rb, rn, off) => {
  if ((ra & 31) === 29 && (rb & 31) === 30 && (rn & 31) === 31) {
    // Function prologue: push rbp; mov rbp, rsp
    return pack([0x55, 0x48, 0x89, 0xe5]);
  }
  const base = preg(rn);
  return pack([
    ...subRspBytes(-off),
    ...memInsn([0x89], preg(ra), base, 0),
    ...memInsn([0x89], preg(rb), base, 8),
  ]);
};

/** LDP Xa, Xb, [Xn], #off */
export const ldpPost = (ra, rb, rn, off) => {
  if ((ra & 31) === 29 && (rb & 31) === 30 && (rn & 31) === 31) {
    return pack([0x5d]); // pop rbp
  }
  const base = preg(rn);
  return pack([
    ...memInsn([0x8b], preg(ra), base, 0),
    ...memInsn([0x8b], preg(rb), base, 8),
    ...addImmRaw(base, base, off),
  ]);
};

/** STR Xt, [Xn, #off]! */
export const strPre = (rt, rn, off) => {
  const base = preg(rn);
  return pack([...subRspBytes(-off), ...memInsn([0x89], preg(rt), base, 0)]);
};
/** LDR Xt, [Xn], #off */
export const ldrPost = (rt, rn, off) => {
  const base = preg(rn);
  return pack([...memInsn([0x8b], preg(rt), base, 0), ...addImmRaw(base, base, off)]);
};

function subRspBytes(n) {
  // sub rsp, imm8/imm32
  if (n >= 0 && n <= 127) return [0x48, 0x83, 0xec, n];
  return [0x48, 0x81, 0xec, ...imm32(n)];
}

function addImmRaw(rd, rn, imm) {
  // lea rd, [rn + imm]
  const d = rd, b = rn;
  const out = [];
  const info = memOperand(out, b, imm);
  const head = [rex(true, d >= 8, false, b >= 8), 0x8d];
  out.unshift(...head);
  out[2] = modrm(info.mod, d & 7, info.b);
  return out;
}

/**
 * Two-pass assembler. Words are emitted in order; labels record a word index;
 * branches and address fixups are patched in finalize().
 */
export class Asm {
  /** @param {number} base absolute virtual address of word 0 */
  constructor(base) {
    this.base = base;
    /** @type {number[]} dense instruction bytes */
    this.bytes = [];
    /** @type {Map<string, number>} byte offsets */
    this.labels = new Map();
    /** @type {{type: string, at: number, len: number, rel: number, label?: string}[]} */
    this.fixups = [];
    /**
     * Offsets of absolute 64-bit immediates (the disp64 field of `movabs`).
     * The PE writer turns these into IMAGE_REL_BASED_DIR64 base relocations so
     * the firmware can load the image away from its preferred base. ELF
     * consumers ignore the list.
     * @type {number[]}
     */
    this.relocs = [];
    /**
     * Optional code regions (the freestanding runtime emits one per routine
     * group). `compactRegions()` drops groups the program never reaches.
     * @type {{name: string, start: number, end: number, labels: string[]}[]}
     */
    this.regions = [];
  }

  /** @param {number[]} bytes */
  emit(bytes) {
    if (Array.isArray(bytes)) {
      for (const b of bytes) {
        if (TRACE_ZERO && b === 0 && this.bytes.length >= 550400 && this.bytes.length <= 550480) {
          console.error(`ZEROBYTE at ${this.bytes.length}`, new Error().stack);
        }
        this.bytes.push(b & 0xff);
      }
      return this.bytes.length;
    }
    if (typeof bytes !== 'number' || !Number.isFinite(bytes)) {
      throw new Error(`Asm.emit: invalid instruction bytes ${String(bytes)}`);
    }
    this.bytes.push(bytes & 0xff);
    return this.bytes.length;
  }

  /** @param {string} name */
  label(name) {
    if (this.labels.has(name)) throw new Error(`duplicate label ${name}`);
    this.labels.set(name, this.bytes.length);
  }

  /** Current PC. */
  pc() {
    return this.base + this.bytes.length;
  }

  /**
   * Append single-byte NOPs (dead space) until the code stream is aligned on
   * `boundary` bytes. Used to land hot loop tops on 32-byte boundaries so the
   * fetch/decode pipeline and µop cache bucket layout stay consistent.
   * The NOPs cost nothing when executed and are skipped entirely on branches.
   */
  alignTo(boundary) {
    while (this.bytes.length % boundary !== 0) this.bytes.push(0x90);
  }

  /** MOV a full 64-bit constant. */
  movImm(rd, value) {
    this.emit(pack(movImmBytes(preg(rd), value)));
  }

  /** ADRP+ADD equivalent: load an absolute address. */
  addr(rd, target) {
    const at = this.bytes.length;
    if (typeof target === 'string') {
      this.emit(pack([rex(true, false, false, preg(rd) >= 8), 0xb8 + (preg(rd) & 7), 0, 0, 0, 0, 0, 0, 0, 0]));
      this.fixups.push({ type: 'abs64', at, len: 10, rel: 2, label: target });
      this.relocs.push(at + 2);
    } else {
      const v = BigInt.asUintN(64, BigInt(target));
      this.emit(pack(movImmBytes(preg(rd), v)));
      const rel = preg(rd) >= 8 ? 2 : 1;
      // Keep numeric addresses relocatable: their final value is only known
      // after the link stage lays out the data segment. The finalizing path
      // ignores this record; `moduleFromCodegen` turns it into an absolute
      // relocation against `__data`.
      this.fixups.push({
        type: 'addrnum', at, len: v > 0xffffffffn ? 10 : 5, rel, address: target,
      });
      // `mov r32, imm32` zero-extends and is not an image address (all image
      // addresses are above 4 GiB in the PE target), so only the 10-byte
      // movabs form needs a base relocation.
      if (v > 0xffffffffn) this.relocs.push(at + 2);
    }
  }

  /** Materialise the instruction stream without resolving fixups. */
  toBuffer() {
    return Buffer.from(this.bytes);
  }

  b(label) {
    const at = this.bytes.length;
    this.emit(pack([0xe9, 0, 0, 0, 0]));
    this.fixups.push({ type: 'rel32', at, len: 5, rel: 1, label });
  }

  bl(label) {
    const at = this.bytes.length;
    this.emit(pack([0xe8, 0, 0, 0, 0]));
    this.fixups.push({ type: 'rel32', at, len: 5, rel: 1, label });
  }

  bcond(cond, label) {
    const cc = jccCode(cond, LAST_FP);
    const at = this.bytes.length;
    this.emit(pack([0x0f, 0x80 | cc, 0, 0, 0, 0]));
    this.fixups.push({ type: 'rel32', at, len: 6, rel: 2, label });
  }

  cbz(rt, label) {
    const r = preg(rt);
    // TEST r/m64, r64 puts one operand in the modrm reg field (REX.R) and the
    // other in the r/m field (REX.B); both must be extended for r8-r15.
    const test = [rex(true, r >= 8, false, r >= 8), 0x85, modrm(3, r & 7, r & 7)];
    const at = this.bytes.length;
    this.emit(pack([...test, 0x0f, 0x84, 0, 0, 0, 0]));
    this.fixups.push({ type: 'rel32', at, len: 9, rel: 5, label });
  }

  cbnz(rt, label) {
    const r = preg(rt);
    const test = [rex(true, r >= 8, false, r >= 8), 0x85, modrm(3, r & 7, r & 7)];
    const at = this.bytes.length;
    this.emit(pack([...test, 0x0f, 0x85, 0, 0, 0, 0]));
    this.fixups.push({ type: 'rel32', at, len: 9, rel: 5, label });
  }

  // --- wide vector block ops (AVX-512 / AVX2) ------------------------------
  // Instructions below wrap three access patterns used by the runtime and the
  // local-array lowering:
  //   * zero a full ZMM register (vpxord)
  //   * move one 64-byte block between a scalar base register and ZMM0
  //   * REP MOVSB / REP STOSB (ERMSB fast string ops, always available)
  //
  // The ZMM forms are only emitted when the machine reports avx512f; every call
  // site falls back to the REP path or the existing scalar loop otherwise.

  /** Zero ZMM0..ZMM7 in one instruction (EVEX vpxord). Targets ZMM 0..7 only. */
  vpxord(rz = 0, rn = 0) {
    const z = rz & 7, n = rn & 7;
    if (z >= 8 || n >= 8) throw new Error('vpxord supports zmm0..zmm7 only');
    return this.emit(pack([0x62, 0xf1, 0x7d, 0x48, 0xef, modrm(3, z, n)]));
  }

  /** ZMM0 = [base + disp32] (EVEX vmovdqu64 load). @param {number} base */
  vmovdqu64Load(base = 0, disp = 0) {
    const b = preg(base);
    if (b >= 8) throw new Error('vmovdqu64Load base must be rax..rdi/r8? use reg<8');
    return this.emit(pack([0x62, 0xf1, 0xfe, 0x48, 0x6f, modrm(2, 0, b & 7),
      ...imm32(disp | 0)]));
  }

  /** [base + disp32] = ZMM0 (EVEX vmovdqu64 store). @param {number} base */
  vmovdqu64Store(base = 0, disp = 0) {
    const b = preg(base);
    if (b >= 8) throw new Error('vmovdqu64Store base must be rax..rdi');
    return this.emit(pack([0x62, 0xf1, 0xfe, 0x48, 0x7f, modrm(2, 0, b & 7),
      ...imm32(disp | 0)]));
  }

  /** vzeroupper: clears the dirty AVX upper state so legacy SSE code does not
   *  pay a transition penalty after ZMM stores. */
  vzeroupper() {
    return this.emit(pack([0xc5, 0xf8, 0x77]));
  }

  /** vmovd XMMd, GPRn: XMMd = GPRn (low 32 bits). GPR must be rax..rdi. */
  vmovdFromGpr(xd = 0, gn = 1) {
    const g = preg(gn);
    if (g >= 8) throw new Error('vmovdFromGpr source must be rax..rdi');
    const x = xd & 7;
    // VEX.128.66.0F 6E /r: c5 f9 6e /reg=x, rm=g (verified: gcc emits c5 f9 6e c6)
    return this.emit(pack([0xc5, 0xf9, 0x6e, modrm(3, x, g)]));
  }

  /** vpbroadcastb ZMMd, XMMn: ZMMd = byte lane 0 of XMMn (EVEX.512). Both < 8. */
  vpbroadcastb(zd = 0, xn = 0) {
    const z = zd & 7, x = xn & 7;
    // 62 f2 7d 48 78 /r with modrm reg=z (dest zmm), rm=x (src xmm); binutils
    // reference: 62 f2 7d 48 78 c0 = vpbroadcastb %xmm0,%zmm0
    return this.emit(pack([0x62, 0xf2, 0x7d, 0x48, 0x78, modrm(3, z, x)]));
  }

  /** REP MOVSB: rcx = count, rdi = dst, rsi = src. */
  repMovsb() {
    return this.emit(pack([0xf3, 0xa4]));
  }

  /** REP STOSB: rcx = count, rdi = dst, AL = value. */
  repStosb() {
    return this.emit(pack([0xf3, 0xaa]));
  }

  /** CLD: direction flag = forward. */
  cld() {
    return this.emit(pack([0xfc]));
  }

  /** Replace the placeholder emitted by `subImm(31, 31, 0)` with `frame`. */
  patchSubImm(at, rn, imm) {
    const seq = subImm(rn, rn, imm);
    for (let i = 0; i < seq.length; i++) this.bytes[at + i] = seq[i] & 0xff;
  }

  /**
   * Start a droppable code region. Regions are emitted back to back and must
   * not nest; `compactRegions()` keeps only the ones reachable from the code
   * emitted before the runtime block.
   * @param {string} name
   */
  beginRegion(name) {
    if (this.regions.length && this.regions[this.regions.length - 1].end === null) {
      throw new Error(`nested code region ${name}`);
    }
    this.regions.push({ name, start: this.bytes.length, end: null, labels: [] });
  }

  /** Close the region opened by `beginRegion`. */
  endRegion() {
    const region = this.regions[this.regions.length - 1];
    if (!region || region.end !== null) throw new Error('endRegion without beginRegion');
    region.end = this.bytes.length;
  }

  /**
   * Drop unreachable regions and compact the text.
   *
   * `rootEnd` is the offset where the region block starts: every byte before
   * it is program code and is always kept. A region is live when the program
   * (or a live region) references one of its labels; label references are the
   * same fixups the assembler already records, so this is ordinary
   * mark-and-sweep over the call graph, not a second scan of the source.
   *
   * @param {number} rootEnd
   * @returns {{kept: number, dropped: number}}
   */
  compactRegions(rootEnd) {
    if (!this.regions.length) return { kept: 0, dropped: 0 };
    for (const region of this.regions) {
      if (region.end === null) throw new Error(`unclosed code region ${region.name}`);
      if (region.start < rootEnd) throw new Error(`region ${region.name} starts before rootEnd`);
    }

    /** @type {Map<string, any>} */
    const regionOf = new Map();
    for (const region of this.regions) {
      for (const [label, off] of this.labels) {
        if (off >= region.start && off < region.end) {
          region.labels.push(label);
          regionOf.set(label, region);
        }
      }
    }

    const live = new Set();
    const queue = [];
    const consider = (label) => {
      const region = regionOf.get(label);
      if (region && !live.has(region)) {
        live.add(region);
        queue.push(region);
      }
    };
    for (const fixup of this.fixups) {
      if (fixup.label && fixup.at < rootEnd) consider(fixup.label);
    }
    while (queue.length) {
      const region = queue.pop();
      for (const fixup of this.fixups) {
        if (fixup.label && fixup.at >= region.start && fixup.at < region.end) {
          consider(fixup.label);
        }
      }
    }

    const kept = [{ start: 0, end: rootEnd, newStart: 0 }];
    let next = rootEnd;
    for (const region of this.regions) {
      if (!live.has(region)) continue;
      kept.push({ start: region.start, end: region.end, newStart: next });
      next += region.end - region.start;
    }

    /** @param {number} off @returns {number} -1 when the byte is dropped */
    const remap = (off) => {
      for (const range of kept) {
        if (off >= range.start && off < range.end) return range.newStart + (off - range.start);
      }
      return -1;
    };

    const bytes = [];
    for (const range of kept) {
      for (let i = range.start; i < range.end; i++) bytes.push(this.bytes[i]);
    }

    const labels = new Map();
    for (const [label, off] of this.labels) {
      const at = remap(off);
      if (at >= 0) labels.set(label, at);
    }

    const fixups = [];
    for (const fixup of this.fixups) {
      const at = remap(fixup.at);
      if (at < 0) continue;
      if (fixup.label && !labels.has(fixup.label)) {
        throw new Error(`internal: kept code references dropped label ${fixup.label}`);
      }
      fixups.push({ ...fixup, at });
    }

    const relocs = this.relocs.map(remap).filter((at) => at >= 0);
    const dropped = this.regions.length - live.size;

    this.bytes = bytes;
    this.labels = labels;
    this.fixups = fixups;
    this.relocs = relocs;
    this.regions = [];
    return { kept: live.size, dropped };
  }

  /** Resolve all fixups and return the text buffer. */
  finalize() {
    const buf = Buffer.allocUnsafe(this.bytes.length);
    for (let i = 0; i < this.bytes.length; i++) buf[i] = this.bytes[i] & 0xff;

    for (const f of this.fixups) {
      // Numeric address records exist for the relocatable link path; the
      // finalizing path already wrote the concrete immediate.
      if (f.type === 'addrnum') continue;
      const target = this.labels.get(f.label);
      if (target === undefined) throw new Error(`undefined label ${f.label}`);
      if (f.type === 'rel32') {
        const delta = target - (f.at + f.len);
        buf.writeInt32LE(delta, f.at + f.rel);
      } else if (f.type === 'abs64') {
        buf.writeBigUInt64LE(BigInt(this.base + target), f.at + f.rel);
      }
    }
    return buf;
  }
}

/**
 * AVX-512 (ZMM) support on the machine running this compiler. The x86 back end is
 * freestanding: the emitted ELF images run on the same machine that builds
 * them, so compile-time feature enumeration (env `/proc/cpuinfo`) matches the
 * run target. Set `MSR_NO_ZMM=1` to fall back to scalar/`REP` code paths, or
 * force it on for a target you know has it with `MSR_ZMM=1`.
 * @returns {boolean}
 */
let avxCache = null;
export function nativeAvx512() {
  if (flag('NO_ZMM')) return false;
  if (flag('ZMM')) return true;
  if (avxCache !== null) return avxCache;
  try {
    const txt = readSystemText('/proc/cpuinfo');
    const m = txt ? /^flags\s*:.*$/m.exec(txt) : null;
    avxCache = !!m && m[0].includes('avx512f');
  } catch {
    avxCache = false;
  }
  return avxCache;
}

/** Map AArch64 condition codes to x86 Jcc opcodes. */
function jccCode(cond, fp) {
  if (fp) {
    switch (cond) {
      case COND.EQ: return 0x4;  // je
      case COND.NE: return 0x5;  // jne
      case COND.LT: case COND.MI: return 0x2;  // jb
      case COND.LE: case COND.LS: return 0x6;  // jbe
      case COND.GT: return 0x7;  // ja
      case COND.GE: return 0x3;  // jae
      case COND.HI: return 0x7;
      case COND.CS: return 0x2;
      case COND.CC: return 0x3;
      default: return 0x4;
    }
  }
  switch (cond) {
    case COND.EQ: return 0x4;  // je
    case COND.NE: return 0x5;  // jne
    case COND.LT: return 0xc;  // jl
    case COND.LE: return 0xe;  // jle
    case COND.GT: return 0xf;  // jg
    case COND.GE: return 0xd;  // jge
    case COND.MI: return 0x8;  // js
    case COND.PL: return 0x9;  // jns
    case COND.HI: return 0x7;  // ja
    case COND.LS: return 0x6;  // jbe
    // AArch64 `CS`/`CC` mean "carry set/clear", i.e. unsigned >= / <. x86 CF
    // is the borrow flag, so `CS` is `jae` and `CC` is `jb` (not the reverse).
    case COND.CS: return 0x3;  // jae
    case COND.CC: return 0x2;  // jb
    default: return 0x4;
  }
}
