/**
 * AArch64 instruction interpreter for the pure-JS UEFI emulator.
 *
 * The decoder covers the subset emitted by `lib/a64/encode.js`, the shared MIR
 * generator and the freestanding runtime: MOVZ/MOVK, add/sub/logical (immediate
 * and shifted register), bitfield moves, variable shifts, multiply/divide,
 * loads and stores (including pre/post-indexed and pair forms), ADR/ADRP,
 * all branch forms, and scalar double-precision floating point. An instruction
 * outside that surface raises `EmulatorError` with the PC and the raw word; the
 * emulator never skips it.
 *
 * Firmware calls follow AAPCS64: arguments x0-x7, return in x0, stack 16-byte
 * aligned. Normal BL/BLR set x30; a call whose target is a synthetic firmware
 * service is dispatched to `UefiEnvironment.invoke` instead of executing bytes.
 */

import { EmulatorError } from '../errors.js';

const MASK64 = (1n << 64n) - 1n;
const MASK32 = 0xffffffffn;

/** @param {number|bigint} v */
const u64 = (v) => BigInt.asUintN(64, BigInt(v));
/** @param {number|bigint} v */
const s64 = (v) => BigInt.asIntN(64, BigInt(v));
/** @param {number} v @param {number} bits */
const signExtend = (v, bits) => BigInt.asIntN(bits, BigInt(v));
/** @param {number} bits */
const widthMask = (bits) => (bits === 64 ? MASK64 : (1n << BigInt(bits)) - 1n);
/** @param {number} n */
const ones = (n) => (n >= 64 ? MASK64 : (1n << BigInt(n)) - 1n);

/** @param {bigint} value @param {number} amount @param {number} width */
function ror(value, amount, width) {
  const mask = widthMask(width);
  const a = ((amount % width) + width) % width;
  if (a === 0) return value & mask;
  return ((value >> BigInt(a)) | (value << BigInt(width - a))) & mask;
}

/**
 * ARM `DecodeBitMasks`. Returns the field mask and the sign/zero extension
 * mask for UBFM/SBFM. `width` is 32 or 64.
 */
function decodeBitMasks(N, imms, immr, width) {
  const notImms = (~imms) & 0x3f;
  const combined = ((N & 1) << 6) | notImms;
  let len = 0;
  for (let i = 6; i >= 0; i--) {
    if (combined & (1 << i)) { len = i; break; }
  }
  if (len < 1) throw new EmulatorError('invalid bitfield move encoding');
  const levels = (1 << len) - 1;
  const S = imms & levels;
  const R = immr & levels;
  const esize = 1 << len;
  const d = (S - R) & levels; // 6-bit subtract, low `len` bits
  const welem = ones(S + 1) & widthMask(esize);
  const telem = ones(d + 1) & widthMask(esize);
  const wmask = replicate(d !== 0 ? ror(welem, R, esize) : welem, width, esize);
  const tmask = replicate(telem, width, esize);
  return { wmask, tmask, S };
}

/** @param {bigint} elem @param {number} width @param {number} esize */
function replicate(elem, width, esize) {
  let out = 0n;
  for (let i = 0; i < width; i += esize) out |= elem << BigInt(i);
  return out & widthMask(width);
}

export class Arm64Cpu {
  /**
   * @param {import('./memory.js').Memory} memory
   * @param {import('./uefi.js').UefiEnvironment} env
   * @param {{entry: number, maxSteps?: number}} opts
   */
  constructor(memory, env, opts) {
    this.memory = memory;
    this.env = env;
    this.arch = 'aarch64';
    this.x = new Array(32).fill(0n); // x31 is never stored; XZR reads as zero
    this.d = new Array(32).fill(0n);
    this.sp = u64(BigInt(env.stackBase + env.stackSize) & ~0xfn);
    // Firmware delivers ImageHandle/SystemTable in x0/x1 and a return address
    // in x30. The entry stub saves X29/X30 and later returns through X30.
    this.x[0] = u64(env.imageHandle);
    this.x[1] = 0n; // patched by the runner once the system table exists
    this.returnSentinel = MASK64 - 0xfn;
    this.x[30] = this.returnSentinel;
    this.pc = Number(opts.entry);
    this.halted = false;
    this.exitStatus = 0n;
    this.steps = 0;
    this.maxSteps = opts.maxSteps ?? 50_000_000;
    this.flags = { n: false, z: false, c: false, v: false };
    this.lastPc = this.pc;
    this._data = new DataView(new ArrayBuffer(8));
  }

  /** AAPCS64 argument slot `index` for a firmware service. */
  arg(index) {
    if (index < 8) return this.x[index];
    return this.memory.read64(this.sp + BigInt((index - 8) * 8));
  }

  setReturn(value) {
    this.x[0] = u64(value);
  }

  halt(status = 0n) {
    this.halted = true;
    this.exitStatus = u64(status);
  }

  run() {
    while (!this.halted) {
      if (this.steps >= this.maxSteps) {
        throw new EmulatorError(`instruction budget exhausted after ${this.steps} steps`, {
          arch: this.arch, pc: this.pc,
        });
      }
      this.step();
    }
    return this.exitStatus;
  }

  step() {
    const pc = this.pc;
    this.lastPc = pc;
    const word = this.memory.read32(pc);
    this.pc = pc + 4;
    try {
      this.execute(word, pc);
    } catch (err) {
      if (err instanceof EmulatorError && err.pc === null) {
        throw new EmulatorError(err.message, {
          arch: this.arch, pc, bytes: this._bytesAt(pc), service: err.service,
        });
      }
      throw err;
    }
    this.steps++;
  }

  _bytesAt(pc) {
    try {
      return this.memory.readBytes(pc, 4);
    } catch {
      return null;
    }
  }

  readX(n) {
    return n === 31 ? 0n : this.x[n];
  }

  readW(n, width) {
    return this.readX(n) & widthMask(width);
  }

  writeX(n, value) {
    if (n !== 31) this.x[n] = u64(value);
  }

  /** Writes zero-extend the upper half; X31 is the discard register. */
  writeW(n, width, value) {
    if (n === 31) return;
    this.x[n] = width === 64 ? u64(value) : (BigInt(value) & MASK32);
  }

  readSP() {
    return this.sp;
  }

  writeSP(value) {
    this.sp = u64(value);
  }

  setNZCV(n, z, c, v) {
    this.flags.n = n;
    this.flags.z = z;
    this.flags.c = c;
    this.flags.v = v;
  }

  cond(cc) {
    const { n, z, c, v } = this.flags;
    switch (cc & 0xf) {
      case 0x0: return z;
      case 0x1: return !z;
      case 0x2: return c;
      case 0x3: return !c;
      case 0x4: return n;
      case 0x5: return !n;
      case 0x6: return v;
      case 0x7: return !v;
      case 0x8: return c && !z;
      case 0x9: return !c || z;
      case 0xa: return n === v;
      case 0xb: return n !== v;
      case 0xc: return !z && n === v;
      case 0xd: return z || n !== v;
      case 0xe: return true;
      default: return true;
    }
  }

  addSub(a, b, width, subtract, setFlags) {
    const mask = widthMask(width);
    const sign = 1n << BigInt(width - 1);
    const ua = a & mask;
    const ub = b & mask;
    const result = (subtract ? ua - ub : ua + ub) & mask;
    if (setFlags) {
      const n = (result & sign) !== 0n;
      const z = result === 0n;
      const c = subtract ? ua >= ub : (ua + ub) > mask;
      const overflow = subtract
        ? ((ua ^ ub) & (ua ^ result) & sign) !== 0n
        : ((~(ua ^ ub) & (ua ^ result) & sign)) !== 0n;
      this.setNZCV(n, z, c, overflow);
    }
    return result;
  }

  logic(a, b, width, op, setFlags) {
    const mask = widthMask(width);
    let result;
    if (op === 0) result = (a & b) & mask;
    else if (op === 1) result = (a | b) & mask;
    else result = (a ^ b) & mask;
    if (setFlags) {
      const sign = 1n << BigInt(width - 1);
      this.setNZCV((result & sign) !== 0n, result === 0n, false, false);
    }
    return result;
  }

  shifted(value, type, amount, width) {
    const mask = widthMask(width);
    const amt = amount % width;
    if (amt === 0) {
      if (type === 2) value = value & mask;
      return value & mask;
    }
    if (type === 0) return (value << BigInt(amt)) & mask;
    if (type === 1) return (value & mask) >> BigInt(amt);
    if (type === 2) return BigInt.asUintN(width, BigInt.asIntN(width, value) >> BigInt(amt));
    return ror(value & mask, amt, width);
  }

  load(addr, size, signed = false) {
    const a = this._addr(addr);
    let v;
    switch (size) {
      case 1: v = BigInt(this.memory.read8(a)); break;
      case 2: v = BigInt(this.memory.read16(a)); break;
      case 4: v = BigInt(this.memory.read32(a)); break;
      default: v = this.memory.read64(a); break;
    }
    return signed ? u64(signExtend(v, size * 8)) : v;
  }

  store(addr, size, value) {
    const a = this._addr(addr);
    const v = u64(value);
    if (size === 1) this.memory.write8(a, Number(v & 0xffn));
    else if (size === 2) this.memory.write16(a, Number(v & 0xffffn));
    else if (size === 4) this.memory.write32(a, Number(v & MASK32));
    else this.memory.write64(a, v);
  }

  _addr(addr) {
    const v = u64(addr);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new EmulatorError(`address 0x${v.toString(16)} is outside the safe range`);
    }
    return Number(v);
  }

  branchTo(target) {
    const t = u64(target);
    if (t === this.returnSentinel) {
      this.halted = true;
      this.exitStatus = this.x[0];
      this.pc = 0;
      return;
    }
    this.pc = Number(t);
  }

  callTo(target, returnAddress) {
    this.writeX(30, returnAddress);
    const t = u64(target);
    if (this.env.isService(Number(t))) {
      this.env.invoke(Number(t), this);
      return;
    }
    this.branchTo(t);
  }

  execute(w, pc) {
    // MOVZ / MOVZ-32
    if (((w & 0x7f800000) >>> 0) === 0x52800000) {
      const width = (w >>> 31) ? 64 : 32;
      const hw = (w >>> 21) & 3;
      const imm = BigInt((w >>> 5) & 0xffff) << BigInt(hw * 16);
      this.writeW(w & 31, width, imm);
      return;
    }
    // MOVK / MOVK-32
    if (((w & 0x7f800000) >>> 0) === 0x72800000) {
      const width = (w >>> 31) ? 64 : 32;
      const hw = (w >>> 21) & 3;
      const shift = hw * 16;
      const mask = widthMask(width);
      const imm = BigInt((w >>> 5) & 0xffff) << BigInt(shift);
      const old = this.readX(w & 31);
      const clear = widthMask(width) ^ (0xffffn << BigInt(shift));
      this.writeW(w & 31, width, ((old & mask) & clear) | imm);
      return;
    }
    // ADD / SUB / ADDS / SUBS immediate
    if (((w & 0x1f000000) >>> 0) === 0x11000000 && ((w & 0x10000000) >>> 0) !== 0) {
      const sf = (w >>> 31) & 1;
      const width = sf ? 64 : 32;
      const subtract = (w >>> 30) & 1;
      const setFlags = (w >>> 29) & 1;
      const sh = (w >>> 22) & 1;
      const imm = BigInt((w >>> 10) & 0xfff) << BigInt(sh ? 12 : 0);
      const rn = (w >>> 5) & 31;
      const rd = w & 31;
      const a = rn === 31 ? this.readSP() : this.readX(rn);
      const result = this.addSub(a & widthMask(width), imm, width, subtract === 1, setFlags === 1);
      if (setFlags) {
        if (rd !== 31) this.writeW(rd, width, result);
      } else if (rd === 31) {
        this.writeSP(result);
      } else {
        this.writeW(rd, width, result);
      }
      return;
    }
    // ADD / SUB / ADDS / SUBS shifted register
    if (((w & 0xff200000) >>> 0) === 0x0b000000 ||
        ((w & 0xff200000) >>> 0) === 0x4b000000 ||
        ((w & 0xff200000) >>> 0) === 0x2b000000 ||
        ((w & 0xff200000) >>> 0) === 0x6b000000 ||
        ((w & 0xff200000) >>> 0) === 0x8b000000 ||
        ((w & 0xff200000) >>> 0) === 0xcb000000 ||
        ((w & 0xff200000) >>> 0) === 0xab000000 ||
        ((w & 0xff200000) >>> 0) === 0xeb000000) {
      const width = (w >>> 31) ? 64 : 32;
      const subtract = ((w >>> 30) & 1) === 1;
      const setFlags = ((w >>> 29) & 1) === 1;
      const type = (w >>> 22) & 3;
      const rm = (w >>> 16) & 31;
      const amount = (w >>> 10) & 0x3f;
      const rn = (w >>> 5) & 31;
      const rd = w & 31;
      const b = this.shifted(this.readX(rm), type, amount, width);
      const a = this.readW(rn, width);
      const result = this.addSub(a, b, width, subtract, setFlags);
      if (!setFlags || rd !== 31) this.writeW(rd, width, result);
      return;
    }
    // AND / ORR / EOR / ANDS shifted register
    if (((w & 0xff200000) >>> 0) === 0x0a000000 ||
        ((w & 0xff200000) >>> 0) === 0x2a000000 ||
        ((w & 0xff200000) >>> 0) === 0x4a000000 ||
        ((w & 0xff200000) >>> 0) === 0x6a000000 ||
        ((w & 0xff200000) >>> 0) === 0x8a000000 ||
        ((w & 0xff200000) >>> 0) === 0xaa000000 ||
        ((w & 0xff200000) >>> 0) === 0xca000000 ||
        ((w & 0xff200000) >>> 0) === 0xea000000) {
      const width = (w >>> 31) ? 64 : 32;
      const op = (w >>> 29) & 3;
      const invert = ((w >>> 21) & 1) === 1;
      const type = (w >>> 22) & 3;
      const rm = (w >>> 16) & 31;
      const amount = (w >>> 10) & 0x3f;
      const rn = (w >>> 5) & 31;
      const rd = w & 31;
      let b = this.shifted(this.readX(rm), type, amount, width);
      if (invert) b = (~b) & widthMask(width);
      const a = this.readW(rn, width);
      const result = this.logic(a, b, width, op === 3 ? 0 : op, op === 3);
      if (op !== 3 || rd !== 31) this.writeW(rd, width, result);
      return;
    }
    // UBFM / SBFM (bitfield move, including lsl/lsr/asr/uxt*/sxt* aliases)
    if (((w & 0x7f800000) >>> 0) === 0x53000000 || ((w & 0x7f800000) >>> 0) === 0x13000000) {
      const width = (w >>> 31) ? 64 : 32;
      const signed = ((w & 0x7f800000) >>> 0) === 0x13000000;
      const N = (w >>> 22) & 1;
      const immr = (w >>> 16) & 0x3f;
      const imms = (w >>> 10) & 0x3f;
      const rn = (w >>> 5) & 31;
      const rd = w & 31;
      const mask = widthMask(width);
      const { wmask, tmask, S } = decodeBitMasks(N, imms, immr, width);
      const src = this.readX(rn) & mask;
      const bot = ror(src, immr, width) & wmask;
      let result;
      if (signed) {
        const sign = ((src >> BigInt(S)) & 1n) === 1n ? mask : 0n;
        result = (sign & (~tmask & mask)) | (bot & tmask);
      } else {
        result = bot & tmask;
      }
      this.writeW(rd, width, result);
      return;
    }
    // EXTR (also ROR immediate alias)
    if (((w & 0xffe00000) >>> 0) === 0x13800000 || ((w & 0xffe00000) >>> 0) === 0x93c00000) {
      const width = (w >>> 31) ? 64 : 32;
      const rm = (w >>> 16) & 31;
      const lsb = (w >>> 10) & 0x3f;
      const rn = (w >>> 5) & 31;
      const rd = w & 31;
      const mask = widthMask(width);
      const hi = this.readX(rm) & mask;
      const lo = this.readX(rn) & mask;
      const pair = (hi << BigInt(width)) | lo;
      this.writeW(rd, width, (pair >> BigInt(lsb)) & mask);
      return;
    }
    // MADD / MSUB (MUL is MADD with Ra = XZR)
    if (((w & 0xff208000) >>> 0) === 0x9b000000 || ((w & 0xff208000) >>> 0) === 0x9b008000 ||
        ((w & 0xff208000) >>> 0) === 0x1b000000 || ((w & 0xff208000) >>> 0) === 0x1b008000) {
      const width = (w >>> 31) ? 64 : 32;
      const subtract = ((w >>> 15) & 1) === 1;
      const rm = (w >>> 16) & 31;
      const ra = (w >>> 10) & 31;
      const rn = (w >>> 5) & 31;
      const rd = w & 31;
      const product = this.readW(rn, width) * this.readW(rm, width);
      const addend = this.readW(ra, width);
      const result = subtract ? addend - product : addend + product;
      this.writeW(rd, width, result);
      return;
    }
    // SDIV / UDIV
    if (((w & 0xffe0fc00) >>> 0) === 0x9ac00c00 || ((w & 0xffe0fc00) >>> 0) === 0x9ac00800 ||
        ((w & 0xffe0fc00) >>> 0) === 0x1ac00c00 || ((w & 0xffe0fc00) >>> 0) === 0x1ac00800) {
      const width = (w >>> 31) ? 64 : 32;
      const signed = ((w >>> 10) & 0x3f) === 0x3;
      const rm = (w >>> 16) & 31;
      const rn = (w >>> 5) & 31;
      const rd = w & 31;
      const divisor = this.readW(rm, width);
      const dividend = this.readW(rn, width);
      let result = 0n;
      if (divisor !== 0n) {
        if (signed) {
          const d = BigInt.asIntN(width, dividend);
          const v = BigInt.asIntN(width, divisor);
          if (d === -(1n << BigInt(width - 1)) && v === -1n) result = d;
          else result = d / v;
        } else {
          result = dividend / divisor;
        }
      }
      this.writeW(rd, width, result);
      return;
    }
    // LSLV / LSRV / ASRV
    if (((w & 0xffe0fc00) >>> 0) === 0x9ac02000 || ((w & 0xffe0fc00) >>> 0) === 0x9ac02400 ||
        ((w & 0xffe0fc00) >>> 0) === 0x9ac02800 ||
        ((w & 0xffe0fc00) >>> 0) === 0x1ac02000 || ((w & 0xffe0fc00) >>> 0) === 0x1ac02400 ||
        ((w & 0xffe0fc00) >>> 0) === 0x1ac02800) {
      const width = (w >>> 31) ? 64 : 32;
      // LSLV/LSRV/ASRV put the shift kind in bits 15-10: 0x08/0x09/0x0a.
      const op = (w >>> 10) & 0x3f;
      const type = op === 0x08 ? 0 : op === 0x09 ? 1 : 2;
      const rm = (w >>> 16) & 31;
      const rn = (w >>> 5) & 31;
      const rd = w & 31;
      const amount = Number(this.readX(rm) & BigInt(width - 1));
      this.writeW(rd, width, this.shifted(this.readX(rn), type, amount, width));
      return;
    }
    // REV16 / REV (32) / REV (64)
    if (((w & 0xfffffc00) >>> 0) === 0x5ac00400 || ((w & 0xfffffc00) >>> 0) === 0x5ac00800 ||
        ((w & 0xfffffc00) >>> 0) === 0xdac00c00) {
      const key = (w & 0xfffffc00) >>> 0;
      const rn = (w >>> 5) & 31;
      const rd = w & 31;
      let value = this.readX(rn);
      let out;
      if (key === 0x5ac00400) {
        out = 0n;
        for (let i = 0; i < 2; i++) {
          const half = (value >> BigInt(i * 16)) & 0xffffn;
          out |= ((half & 0xffn) << 8n | (half >> 8n)) << BigInt(i * 16);
        }
        out &= MASK32;
      } else if (key === 0x5ac00800) {
        out = 0n;
        for (let i = 0; i < 4; i++) {
          out = (out << 8n) | ((value >> BigInt(i * 8)) & 0xffn);
        }
        out &= MASK32;
      } else {
        out = 0n;
        for (let i = 0; i < 8; i++) {
          out = (out << 8n) | ((value >> BigInt(i * 8)) & 0xffn);
        }
      }
      this.writeW(rd, key === 0xdac00c00 ? 64 : 32, out);
      return;
    }
    // ADR / ADRP
    if (((w & 0x9f000000) >>> 0) === 0x10000000 || ((w & 0x9f000000) >>> 0) === 0x90000000) {
      const page = ((w & 0x80000000) >>> 0) !== 0;
      const immlo = (w >>> 29) & 3;
      const immhi = (w >>> 5) & 0x7ffff;
      const imm = signExtend((immhi << 2) | immlo, 21);
      const base = page ? (BigInt(pc) & ~0xfffn) : BigInt(pc);
      this.writeX(w & 31, base + (imm << 12n));
      return;
    }
    // B / BL
    if (((w & 0xfc000000) >>> 0) === 0x14000000 || ((w & 0xfc000000) >>> 0) === 0x94000000) {
      const rel = signExtend(w & 0x3ffffff, 26) << 2n;
      const target = BigInt(pc) + rel;
      if (((w & 0xfc000000) >>> 0) === 0x94000000) this.callTo(target, pc + 4);
      else this.branchTo(target);
      return;
    }
    // B.cond
    if (((w & 0xff000010) >>> 0) === 0x54000000) {
      const rel = signExtend((w >>> 5) & 0x7ffff, 19) << 2n;
      if (this.cond((w & 0xf) >>> 0)) this.branchTo(BigInt(pc) + rel);
      return;
    }
    // CBZ / CBNZ
    if (((w & 0x7f000000) >>> 0) === 0x34000000 || ((w & 0x7f000000) >>> 0) === 0x35000000) {
      const width = (w >>> 31) ? 64 : 32;
      const nonzero = ((w >>> 24) & 1) === 1;
      const rt = w & 31;
      const rel = signExtend((w >>> 5) & 0x7ffff, 19) << 2n;
      const value = this.readW(rt, width);
      if ((value !== 0n) === nonzero) this.branchTo(BigInt(pc) + rel);
      return;
    }
    // BR / BLR / RET
    if (((w & 0xfffffc1f) >>> 0) === 0xd61f0000 ||
        ((w & 0xfffffc1f) >>> 0) === 0xd63f0000 ||
        ((w & 0xfffffc1f) >>> 0) === 0xd65f0000) {
      const key = (w & 0xfffffc1f) >>> 0;
      const rn = (w >>> 5) & 31;
      const target = rn === 30 ? this.x[30] : this.readX(rn);
      if (key === 0xd63f0000) this.callTo(target, pc + 4);
      else this.branchTo(target);
      return;
    }
    // SVC — a Linux process reaches its ABI here; firmware images have no
    // syscall environment, so the environment itself rejects the call.
    if (((w & 0xffe0001f) >>> 0) === 0xd4000001) {
      if (!this.env || typeof this.env.syscall !== 'function') {
        throw new EmulatorError('SVC executed without a syscall environment', {
          arch: this.arch, pc, bytes: this._bytesAt(pc),
        });
      }
      this.env.syscall(this);
      return;
    }
    // Pair loads/stores: STP/LDP (64-bit) signed offset, pre-index, post-index.
    if (((w & 0xffc00000) >>> 0) === 0xa9800000 || ((w & 0xffc00000) >>> 0) === 0xa8c00000 ||
        ((w & 0xffc00000) >>> 0) === 0xa9000000 || ((w & 0xffc00000) >>> 0) === 0xa9400000 ||
        ((w & 0xffc00000) >>> 0) === 0xa9c00000) {
      const key = (w & 0xffc00000) >>> 0;
      const load = key === 0xa8c00000 || key === 0xa9400000 ||
        key === 0xa9c00000;
      const pre = key === 0xa9800000 || key === 0xa9c00000;
      const post = key === 0xa8c00000;
      const offset = signExtend((w >>> 15) & 0x7f, 7) * 8n;
      const rt = w & 31;
      const rt2 = (w >>> 10) & 31;
      const rn = (w >>> 5) & 31;
      const base = rn === 31 ? this.readSP() : this.readX(rn);
      const address = post ? base : base + offset;
      if (load) {
        const a = this.load(address, 8);
        const b = this.load(address + 8n, 8);
        this.writeX(rt, a);
        this.writeX(rt2, b);
      } else {
        this.store(address, 8, this.readX(rt));
        this.store(address + 8n, 8, this.readX(rt2));
      }
      if (pre) this.writeSPOrReg(rn, address);
      else if (post) this.writeSPOrReg(rn, base + offset);
      return;
    }
    // Single loads/stores.
    if (this.executeLoadStore(w)) return;
    // Scalar floating point.
    if (this.executeFp(w)) return;
    throw new EmulatorError(`unknown AArch64 instruction 0x${w.toString(16)}`, {
      arch: this.arch, pc, bytes: this._bytesAt(pc),
    });
  }

  /** Write a base register, honouring Rn = 31 as SP. */
  writeSPOrReg(rn, value) {
    if (rn === 31) this.writeSP(value);
    else this.writeX(rn, value);
  }

  executeLoadStore(w) {
    const key = (w & 0xffe00c00) >>> 0;
    const unsignedKey = (w & 0xffc00000) >>> 0;
    // size = access width in bytes, signed = sign-extended load.
    let size = 0;
    let load = false;
    let signed = false;
    if (key === 0xf8400400) { load = true; size = 8; }          // LDR X post
    else if (key === 0xf8400c00) { load = true; size = 8; }     // LDR X pre
    else if (key === 0xf8400000) { load = true; size = 8; }     // LDUR X
    else if (key === 0xf8000400) { load = false; size = 8; }    // STR X post
    else if (key === 0xf8000c00) { load = false; size = 8; }    // STR X pre
    else if (key === 0xf8000000) { load = false; size = 8; }    // STUR X
    else if (key === 0xb8400400) { load = true; size = 4; }
    else if (key === 0xb8400c00) { load = true; size = 4; }
    else if (key === 0xb8400000) { load = true; size = 4; }     // LDUR W
    else if (key === 0xb8000400) { load = false; size = 4; }
    else if (key === 0xb8000c00) { load = false; size = 4; }
    else if (key === 0xb8000000) { load = false; size = 4; }    // STUR W
    else if (key === 0x38400000) { load = true; size = 1; }     // LDURB
    else if (key === 0x38000000) { load = false; size = 1; }    // STURB
    else if (key === 0x78400000) { load = true; size = 2; }     // LDURH
    else if (key === 0x78000000) { load = false; size = 2; }    // STURH
    else if (key === 0x78800000) { load = true; size = 2; signed = true; } // LDURSH
    else if (unsignedKey === 0xf9400000) { load = true; size = 8; }
    else if (unsignedKey === 0xf9000000) { load = false; size = 8; }
    else if (unsignedKey === 0xb9400000) { load = true; size = 4; }
    else if (unsignedKey === 0xb9000000) { load = false; size = 4; }
    else if (unsignedKey === 0x39400000) { load = true; size = 1; }
    else if (unsignedKey === 0x39000000) { load = false; size = 1; }
    else if (unsignedKey === 0x79400000) { load = true; size = 2; }
    else if (unsignedKey === 0x79000000) { load = false; size = 2; }
    else if (unsignedKey === 0x79c00000) { load = true; size = 2; signed = true; }
    else return false;

    const pre = key === 0xf8400c00 || key === 0xf8000c00 ||
      key === 0xb8400c00 || key === 0xb8000c00;
    const post = key === 0xf8400400 || key === 0xf8000400 ||
      key === 0xb8400400 || key === 0xb8000400;
    const unscaled = !pre && !post && (key === 0xf8400000 || key === 0xf8000000 ||
      key === 0xb8400000 || key === 0xb8000000 ||
      key === 0x38400000 || key === 0x38000000 ||
      key === 0x78400000 || key === 0x78000000 || key === 0x78800000);

    const rn = (w >>> 5) & 31;
    const rt = w & 31;
    const base = rn === 31 ? this.readSP() : this.readX(rn);
    let offset;
    if (unscaled || pre || post) {
      offset = signExtend((w >>> 12) & 0x1ff, 9);
    } else {
      offset = BigInt((w >>> 10) & 0xfff) * BigInt(size);
    }
    const address = post ? base : base + offset;
    if (load) {
      const value = this.load(address, size, signed);
      this.writeW(rt, size === 8 ? 64 : (signed ? 64 : 32), value);
    } else {
      this.store(address, size, this.readX(rt));
    }
    if (pre) this.writeSPOrReg(rn, address);
    else if (post) this.writeSPOrReg(rn, base + offset);
    return true;
  }

  executeFp(w) {
    if (((w & 0xfffffc00) >>> 0) === 0x9e670000) { // FMOV Dd, Xn
      const rn = (w >>> 5) & 31;
      this.d[w & 31] = this.readX(rn);
      return true;
    }
    if (((w & 0xfffffc00) >>> 0) === 0x9e660000) { // FMOV Xd, Dn
      const rn = (w >>> 5) & 31;
      this.writeX(w & 31, this.d[rn]);
      return true;
    }
    if (((w & 0xfffffc00) >>> 0) === 0x9e620000) { // SCVTF Dd, Xn
      const rn = (w >>> 5) & 31;
      this.d[w & 31] = this.doubleBits(Number(s64(this.readX(rn))));
      return true;
    }
    if (((w & 0xfffffc00) >>> 0) === 0x9e780000) { // FCVTZS Xd, Dn
      const rn = (w >>> 5) & 31;
      const value = this.doubleValue(this.d[rn]);
      this.writeX(w & 31, BigInt(Math.trunc(value)));
      return true;
    }
    const key = (w & 0xffe0fc00) >>> 0;
    if (key === 0x1e602800 || key === 0x1e603800 ||
        key === 0x1e600800 || key === 0x1e601800) {
      const rm = (w >>> 16) & 31;
      const rn = (w >>> 5) & 31;
      const rd = w & 31;
      const a = this.doubleValue(this.d[rn]);
      const b = this.doubleValue(this.d[rm]);
      let result;
      if (key === 0x1e602800) result = a + b;
      else if (key === 0x1e603800) result = a - b;
      else if (key === 0x1e600800) result = a * b;
      else result = a / b;
      this.d[rd] = this.doubleBits(result);
      return true;
    }
    if (key === 0x1e602000) { // FCMP Dn, Dm
      const rm = (w >>> 16) & 31;
      const rn = (w >>> 5) & 31;
      this.compareDouble(this.doubleValue(this.d[rn]), this.doubleValue(this.d[rm]));
      return true;
    }
    // One-source FP forms share the two-source mask, so FNEG needs the full
    // bits-31..10 key to distinguish it from FMOV (bit 16 selects negate).
    if (((w & 0xfffffc00) >>> 0) === 0x1e614000) { // FNEG Dd, Dn
      const rn = (w >>> 5) & 31;
      this.d[w & 31] = this.doubleBits(-this.doubleValue(this.d[rn]));
      return true;
    }
    return false;
  }

  compareDouble(a, b) {
    if (Number.isNaN(a) || Number.isNaN(b)) {
      this.setNZCV(false, false, true, true);
    } else if (a === b) {
      this.setNZCV(false, true, true, false);
    } else if (a < b) {
      this.setNZCV(true, false, false, false);
    } else {
      this.setNZCV(false, false, true, false);
    }
  }

  doubleValue(bits) {
    this._data.setBigUint64(0, u64(bits), true);
    return this._data.getFloat64(0, true);
  }

  doubleBits(value) {
    this._data.setFloat64(0, value, true);
    return this._data.getBigUint64(0, true);
  }
}
