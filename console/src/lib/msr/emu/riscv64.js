/**
 * RV64GC instruction interpreter for the owned Linux user-mode emulator.
 *
 * This is the read-only counterpart of `lib/riscv/encode.js`: it executes the
 * RV64 subset emitted by the shared MIR generator (integer, M extension,
 * loads/stores, branches, ecall and scalar double-precision floating point) in
 * the emulator's paged address space. No separate binary, qemu process or external
 * oracle is involved. An instruction outside that surface raises EmulatorError
 * with the PC and raw word; the emulator never skips it.
 */

import { EmulatorError } from '../errors.js';
import '../stdlib/libm.js';

const MASK64 = (1n << 64n) - 1n;
const MASK32 = 0xffffffffn;

const u64 = (v) => BigInt.asUintN(64, BigInt(v));
const s64 = (v) => BigInt.asIntN(64, BigInt(v));
const sx32 = (v) => BigInt.asIntN(32, BigInt(v));
const sign = (value, bits) => BigInt.asIntN(bits, BigInt(value));

/** Physical RV64 registers used by `lib/riscv/encode.js`. */
const R = Object.freeze({
  zero: 0, ra: 1, sp: 2, gp: 3, tp: 4,
  t0: 5, t1: 6, t2: 7, s0: 8, s1: 9,
  a0: 10, a1: 11, a2: 12, a3: 13, a4: 14, a5: 15, a6: 16, a7: 17,
});

/** @param {number} w @param {number} bits */
function immSigned(w, bits) {
  return sign(w, bits);
}

/** Decode a B-type immediate (13 bits, always even). */
function branchImmediate(w) {
  const raw = ((w >>> 31) & 1) << 12 |
    ((w >>> 7) & 1) << 11 |
    ((w >>> 25) & 0x3f) << 5 |
    ((w >>> 8) & 0xf) << 1;
  return immSigned(raw, 13);
}

/** Decode a J-type immediate (21 bits, always even). */
function jumpImmediate(w) {
  const raw = ((w >>> 31) & 1) << 20 |
    ((w >>> 12) & 0xff) << 12 |
    ((w >>> 20) & 1) << 11 |
    ((w >>> 21) & 0x3ff) << 1;
  return immSigned(raw, 21);
}

export class RiscvCpu {
  /**
   * @param {import('./memory.js').Memory} memory
   * @param {import('./linux.js').LinuxEnvironment} env
   * @param {{entry: number, maxSteps?: number}} opts
   */
  constructor(memory, env, opts) {
    this.memory = memory;
    this.env = env;
    this.arch = 'riscv64';
    this.regs = new Array(32).fill(0n);
    /** Floating-point registers hold raw 64-bit bit patterns (double). */
    this.fp = new Array(32).fill(0n);
    this.pc = Number(opts.entry);
    this.lastPc = this.pc;
    this.returnSentinel = MASK64 - 0xfn;
    const stackTop = env.stackBase + env.stackSize;
    this.regs[R.sp] = u64(BigInt(stackTop) & ~0xfn);
    this.regs[R.ra] = this.returnSentinel;
    this.halted = false;
    this.exitStatus = 0n;
    this.steps = 0;
    this.maxSteps = opts.maxSteps ?? 50_000_000;
    this._data = new DataView(new ArrayBuffer(8));
  }

  /** Linux a0-a5, with the syscall number in a7. */
  arg(index) {
    return this.regs[R.a0 + index];
  }

  setReturn(value) {
    this.regs[R.a0] = u64(value);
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
    if ((pc & 3) !== 0) {
      throw new EmulatorError(`misaligned instruction fetch at pc=0x${pc.toString(16)}`, {
        arch: this.arch, pc,
      });
    }
    const word = this.memory.read32(pc);
    // Sequential fallback; branches and ecall handlers may overwrite PC.
    this.pc = pc + 4;
    try {
      this.execute(word >>> 0, pc);
    } catch (err) {
      if (err instanceof EmulatorError && err.pc === null) {
        throw new EmulatorError(err.message, {
          arch: this.arch, pc, bytes: this._bytesAt(word),
        });
      }
      throw err;
    }
    this.steps++;
  }

  _bytesAt(word) {
    return Uint8Array.of(
      word & 0xff, (word >>> 8) & 0xff, (word >>> 16) & 0xff, (word >>> 24) & 0xff,
    );
  }

  _addr(value) {
    const v = u64(value);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new EmulatorError(`address 0x${v.toString(16)} is outside the safe range`);
    }
    return Number(v);
  }

  readReg(n) {
    return n === 0 ? 0n : this.regs[n];
  }

  writeReg(n, value) {
    if (n !== 0) this.regs[n] = u64(value);
  }

  branchTo(target) {
    const t = u64(target);
    if (t === this.returnSentinel) {
      this.halt(this.regs[R.a0]);
      this.pc = 0;
      return;
    }
    if (t > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new EmulatorError(`branch target 0x${t.toString(16)} is outside the safe range`, {
        arch: this.arch, pc: this.lastPc,
      });
    }
    this.pc = Number(t);
  }

  _double(bits) {
    this._data.setBigUint64(0, u64(bits), true);
    return this._data.getFloat64(0, true);
  }

  _bits(value) {
    this._data.setFloat64(0, value, true);
    return u64(this._data.getBigUint64(0, true));
  }

  /** Signed division with RISC-V overflow and divide-by-zero results. */
  _div(dividend, divisor, bits) {
    const min = -(1n << BigInt(bits - 1));
    if (divisor === 0n) return -1n;
    if (dividend === min && divisor === -1n) return min;
    return dividend / divisor;
  }

  _rem(dividend, divisor, bits) {
    const min = -(1n << BigInt(bits - 1));
    if (divisor === 0n) return dividend;
    if (dividend === min && divisor === -1n) return 0n;
    return dividend % divisor;
  }

  execute(w, pc) {
    const opcode = w & 0x7f;
    const rd = (w >>> 7) & 31;
    const funct3 = (w >>> 12) & 7;
    const rs1 = (w >>> 15) & 31;
    const rs2 = (w >>> 20) & 31;
    const funct7 = (w >>> 25) & 0x7f;
    const a = this.readReg(rs1);
    const b = this.readReg(rs2);

    switch (opcode) {
      case 0x37: { // LUI
        this.writeReg(rd, BigInt.asIntN(32, BigInt(w & 0xfffff000)));
        return;
      }
      case 0x17: { // AUIPC
        this.writeReg(rd, BigInt(pc) + BigInt.asIntN(32, BigInt(w & 0xfffff000)));
        return;
      }
      case 0x6f: { // JAL
        const link = BigInt(pc + 4);
        if (rd) this.writeReg(rd, link);
        this.branchTo(BigInt(pc) + jumpImmediate(w));
        return;
      }
      case 0x67: { // JALR
        const target = (a + BigInt(immSigned(w >>> 20, 12))) & ~1n;
        if (rd) this.writeReg(rd, BigInt(pc + 4));
        this.branchTo(target);
        return;
      }
      case 0x63: { // branches
        const offset = BigInt(pc) + branchImmediate(w);
        let taken = false;
        if (funct3 === 0) taken = a === b;
        else if (funct3 === 1) taken = a !== b;
        else if (funct3 === 4) taken = s64(a) < s64(b);
        else if (funct3 === 5) taken = s64(a) >= s64(b);
        else if (funct3 === 6) taken = a < b;
        else if (funct3 === 7) taken = a >= b;
        else throw new EmulatorError(`unsupported branch funct3 ${funct3}`);
        if (taken) this.branchTo(offset);
        return;
      }
      case 0x03: { // loads
        const imm = BigInt(immSigned(w >>> 20, 12));
        const address = this._addr(a + imm);
        let value;
        if (funct3 === 0) value = sign(this.memory.read8(address), 8);
        else if (funct3 === 1) value = sign(this.memory.read16(address), 16);
        else if (funct3 === 2) value = sign(this.memory.read32(address), 32);
        else if (funct3 === 3) value = this.memory.read64(address);
        else if (funct3 === 4) value = BigInt(this.memory.read8(address));
        else if (funct3 === 5) value = BigInt(this.memory.read16(address));
        else if (funct3 === 6) value = BigInt(this.memory.read32(address));
        else throw new EmulatorError(`unsupported load funct3 ${funct3}`);
        this.writeReg(rd, value);
        return;
      }
      case 0x23: { // stores
        const imm = BigInt(immSigned((((w >>> 25) & 0x7f) << 5) | ((w >>> 7) & 0x1f), 12));
        const address = this._addr(a + imm);
        if (funct3 === 0) this.memory.write8(address, Number(b & 0xffn));
        else if (funct3 === 1) this.memory.write16(address, Number(b & 0xffffn));
        else if (funct3 === 2) this.memory.write32(address, Number(b & MASK32));
        else if (funct3 === 3) this.memory.write64(address, b);
        else throw new EmulatorError(`unsupported store funct3 ${funct3}`);
        return;
      }
      case 0x13: { // integer immediates
        const imm = BigInt(immSigned(w >>> 20, 12));
        const shamt = BigInt((w >>> 20) & 0x3f);
        const high = (w >>> 26) & 0x3f;
        let result;
        if (funct3 === 0) result = a + imm;
        else if (funct3 === 1) result = a << shamt;
        else if (funct3 === 2) result = s64(a) < imm ? 1n : 0n;
        else if (funct3 === 3) result = a < u64(imm) ? 1n : 0n;
        else if (funct3 === 4) result = a ^ imm;
        else if (funct3 === 5 && high === 0x10) result = s64(a) >> shamt;
        else if (funct3 === 5) result = a >> shamt;
        else if (funct3 === 6) result = a | imm;
        else if (funct3 === 7) result = a & imm;
        else throw new EmulatorError(`unsupported immediate funct3 ${funct3}`);
        this.writeReg(rd, result);
        return;
      }
      case 0x1b: { // 32-bit integer immediates
        const imm = BigInt(immSigned(w >>> 20, 12));
        const shamt = BigInt((w >>> 20) & 0x1f);
        const high = (w >>> 26) & 0x3f;
        let result;
        if (funct3 === 0) result = sx32(a + imm);
        else if (funct3 === 1) result = sx32((a & MASK32) << shamt);
        else if (funct3 === 5 && high === 0x10) result = sx32(sx32(a) >> shamt);
        else if (funct3 === 5) result = sx32((a & MASK32) >> shamt);
        else throw new EmulatorError(`unsupported immediate-W funct3 ${funct3}`);
        this.writeReg(rd, result);
        return;
      }
      case 0x33: { // integer register
        let result;
        if (funct7 === 0x01) {
          if (funct3 === 0) result = a * b;
          else if (funct3 === 4) result = this._div(s64(a), s64(b), 64);
          else if (funct3 === 5) result = b === 0n ? MASK64 : a / b;
          else if (funct3 === 6) result = this._rem(s64(a), s64(b), 64);
          else if (funct3 === 7) result = b === 0n ? a : a % b;
          else throw new EmulatorError(`unsupported M funct3 ${funct3}`);
        } else if (funct3 === 0) result = funct7 === 0x20 ? a - b : a + b;
        else if (funct3 === 1) result = a << (b & 63n);
        else if (funct3 === 2) result = s64(a) < s64(b) ? 1n : 0n;
        else if (funct3 === 3) result = a < b ? 1n : 0n;
        else if (funct3 === 4) result = a ^ b;
        else if (funct3 === 5) result = funct7 === 0x20 ? s64(a) >> (b & 63n) : a >> (b & 63n);
        else if (funct3 === 6) result = a | b;
        else if (funct3 === 7) result = a & b;
        else throw new EmulatorError(`unsupported register funct3 ${funct3}`);
        this.writeReg(rd, result);
        return;
      }
      case 0x3b: { // 32-bit integer register
        const av = a & MASK32;
        const bv = b & MASK32;
        let result;
        if (funct7 === 0x01) {
          if (funct3 === 0) result = av * bv;
          else if (funct3 === 4) result = this._div(sign(av, 32), sign(bv, 32), 32);
          else if (funct3 === 5) result = bv === 0n ? MASK32 : av / bv;
          else throw new EmulatorError(`unsupported M-W funct3 ${funct3}`);
        } else if (funct3 === 0) result = funct7 === 0x20 ? av - bv : av + bv;
        else if (funct3 === 1) result = av << (bv & 31n);
        else if (funct3 === 5) {
          result = funct7 === 0x20 ? sign(av, 32) >> (bv & 31n) : av >> (bv & 31n);
        } else throw new EmulatorError(`unsupported register-W funct3 ${funct3}`);
        this.writeReg(rd, sx32(result));
        return;
      }
      case 0x53: { // scalar double precision
        const x = this._double(this.fp[rs1]);
        const y = this._double(this.fp[rs2]);
        if (funct7 === 0x01) this.fp[rd] = this._bits(x + y);
        else if (funct7 === 0x05) this.fp[rd] = this._bits(x - y);
        else if (funct7 === 0x09) this.fp[rd] = this._bits(x * y);
        else if (funct7 === 0x0d) this.fp[rd] = this._bits(x / y);
        else if (funct7 === 0x11 && funct3 === 1) {
          this.fp[rd] = this.fp[rs1] ^ (1n << 63n);
        } else if (funct7 === 0x79) {
          this.fp[rd] = a;
        } else if (funct7 === 0x71) {
          this.writeReg(rd, this.fp[rs1]);
        } else if (funct7 === 0x69) {
          this.fp[rd] = this._bits(Number(s64(a)));
        } else if (funct7 === 0x61) {
          this.writeReg(rd, BigInt(Math.trunc(x)));
        } else if (funct7 === 0x51) {
          const comparison = funct3 === 2 ? x === y : funct3 === 1 ? x < y : x <= y;
          this.regs[R.gp] = comparison ? 1n : 0n;
        } else throw new EmulatorError(`unsupported FP funct7 0x${funct7.toString(16)}`);
        return;
      }
      case 0x0f: { // FENCE is a no-op in the in-order interpreter.
        return;
      }
      case 0x73: { // ECALL / EBREAK
        if (w === 0x00000073) {
          this.env.syscall(this);
          return;
        }
        throw new EmulatorError(`unsupported system instruction 0x${w.toString(16)}`, {
          arch: this.arch, pc, bytes: this._bytesAt(w),
        });
      }
      default:
        throw new EmulatorError(`unknown RV64 instruction 0x${w.toString(16)} (opcode 0x${opcode.toString(16)})`, {
          arch: this.arch, pc, bytes: this._bytesAt(w),
        });
    }
  }
}
