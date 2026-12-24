/**
 * x86-64 instruction interpreter for the pure-JS UEFI emulator.
 *
 * The surface is deliberately the subset emitted by `lib/x86_64/encode.js` and
 * the MIR code generator: general-purpose integer arithmetic, loads/stores,
 * calls and branches, scalar SSE double operations, and the REP string forms.
 * Unknown opcodes raise `EmulatorError` with the faulting PC and raw bytes; the
 * emulator never skips an instruction it does not understand.
 *
 * Firmware calls use the Microsoft x64 ABI: the first four arguments are in
 * RCX/RDX/R8/R9 and further arguments live above 32 bytes of shadow space.
 * Internal generated code uses the same physical registers through the
 * source-register map in `encode.ms`.
 */

import { EmulatorError, hexBytes } from '../errors.js';

const MASK64 = (1n << 64n) - 1n;
const MASK32 = 0xffffffffn;
const SIGN64 = 1n << 63n;

const REG_NAMES = [
  'rax', 'rcx', 'rdx', 'rbx', 'rsp', 'rbp', 'rsi', 'rdi',
  'r8', 'r9', 'r10', 'r11', 'r12', 'r13', 'r14', 'r15',
];

const CC_NAMES = [
  'o', 'no', 'b', 'ae', 'e', 'ne', 'be', 'a',
  's', 'ns', 'p', 'np', 'l', 'ge', 'le', 'g',
];

/** @param {number|bigint} v */
const u64 = (v) => BigInt.asUintN(64, BigInt(v));
/** @param {number|bigint} v */
const s64 = (v) => BigInt.asIntN(64, BigInt(v));
/** @param {number} v */
const sign8 = (v) => (v & 0x80 ? v - 0x100 : v);
/** @param {number} v */
const sign32 = (v) => (v & 0x80000000 ? v - 0x100000000 : v);
/** @param {bigint} v */
const parity = (v) => {
  let x = Number(v & 0xffn);
  x ^= x >> 4;
  x ^= x >> 2;
  x ^= x >> 1;
  return (x & 1) === 0;
};

export class X86Cpu {
  /**
   * @param {import('./memory.js').Memory} memory
   * @param {import('./uefi.js').UefiEnvironment} env
   * @param {{entry: number, maxSteps?: number}} opts
   */
  constructor(memory, env, opts) {
    this.memory = memory;
    this.env = env;
    this.arch = 'x86_64';
    this.regs = new Array(16).fill(0n);
    this.xmm = new Array(16).fill(0n);
    this.flags = { cf: false, pf: false, af: false, zf: false, sf: false, of: false };
    this.rip = BigInt(opts.entry);
    this.halted = false;
    this.exitStatus = 0n;
    this.steps = 0;
    this.maxSteps = opts.maxSteps ?? 50_000_000;
    this.stall = false;
    this.lastPc = this.rip;

    // Entry behaves as if firmware called it: RSP points at a return address.
    this.returnSentinel = MASK64 - 0xfn;
    const stackTop = env.stackBase + env.stackSize;
    this.regs[4] = u64(stackTop - 8);
    this.memory.write64(this.regs[4], this.returnSentinel);

    this.rex = { present: false, w: false, r: false, x: false, b: false };
    this.p66 = false;
    this.p67 = false;
    this.pF2 = false;
    this.pF3 = false;
    this._data = new DataView(new ArrayBuffer(8));

    this._instructionStart = this.rip;
  }

  /** Microsoft x64 argument slots used by firmware services. */
  arg(index) {
    switch (index) {
      case 0: return this.regs[1];
      case 1: return this.regs[2];
      case 2: return this.regs[8];
      case 3: return this.regs[9];
      default: {
        const address = u64(this.regs[4] + 0x28n + BigInt((index - 4) * 8));
        return this.memory.read64(address);
      }
    }
  }

  setReturn(value) {
    this.regs[0] = u64(value);
  }

  halt(status = 0n) {
    this.halted = true;
    this.exitStatus = u64(status);
  }

  /** Run until the entry returns, firmware exits, or the step budget expires. */
  run() {
    while (!this.halted) {
      if (this.steps >= this.maxSteps) {
        throw new EmulatorError(`instruction budget exhausted after ${this.steps} steps`, {
          arch: this.arch, pc: this.rip,
        });
      }
      this.step();
    }
    return this.exitStatus;
  }

  step() {
    this.lastPc = this.rip;
    this._instructionStart = this.rip;
    this._data.setBigUint64(0, 0n, true);
    const opcode = this.decodePrefixes();
    this.executeOpcode(opcode);
    this.steps++;
  }

  decodePrefixes() {
    this.rex = { present: false, w: false, r: false, x: false, b: false };
    this.p66 = false;
    this.p67 = false;
    this.pF2 = false;
    this.pF3 = false;
    for (;;) {
      const b = this.fetch8();
      if (b === 0x66) { this.p66 = true; continue; }
      if (b === 0x67) { this.p67 = true; continue; }
      if (b === 0xf2) { this.pF2 = true; continue; }
      if (b === 0xf3) { this.pF3 = true; continue; }
      if (b >= 0x40 && b <= 0x4f) {
        this.rex = {
          present: true,
          w: (b & 8) !== 0,
          r: (b & 4) !== 0,
          x: (b & 2) !== 0,
          b: (b & 1) !== 0,
        };
        continue;
      }
      return b;
    }
  }

  opSize() {
    return this.rex.w ? 8 : (this.p66 ? 2 : 4);
  }

  fetch8() {
    const v = this.memory.read8(this.rip);
    this.rip = u64(this.rip + 1n);
    return v;
  }

  fetch16() {
    const v = this.memory.read16(this.rip);
    this.rip = u64(this.rip + 2n);
    return v;
  }

  fetch32() {
    const v = this.memory.read32(this.rip);
    this.rip = u64(this.rip + 4n);
    return v;
  }

  fetch64() {
    const v = this.memory.read64(this.rip);
    this.rip = u64(this.rip + 8n);
    return v;
  }

  fetchImm(size) {
    if (size === 1) return BigInt(this.fetch8());
    if (size === 2) return BigInt(this.fetch16());
    if (size === 4) return BigInt(this.fetch32());
    return this.fetch64();
  }

  /** Read a ModRM byte and any SIB/displacement bytes. */
  readModRM() {
    const b = this.fetch8();
    const mod = b >> 6;
    const reg = ((b >> 3) & 7) | (this.rex.r ? 8 : 0);
    const rm = (b & 7) | (this.rex.b ? 8 : 0);
    if (mod === 3) return { mod, reg, rm, isReg: true, ea: null };

    let base = null;
    let index = null;
    let scale = 1;
    let disp = 0n;
    let ripRelative = false;
    const rmLow = rm & 7;

    if (rmLow === 4) {
      const sib = this.fetch8();
      scale = 1 << (sib >> 6);
      const idx = ((sib >> 3) & 7) | (this.rex.x ? 8 : 0);
      const baseLow = sib & 7;
      if (!(idx === 4 && !this.rex.x)) index = idx;
      if (baseLow === 5 && mod === 0) {
        disp = BigInt(sign32(this.fetch32()));
      } else {
        base = baseLow | (this.rex.b ? 8 : 0);
      }
    } else if (rmLow === 5 && mod === 0) {
      ripRelative = true;
      disp = BigInt(sign32(this.fetch32()));
    } else {
      base = rm;
    }

    if (mod === 1) disp = BigInt(sign8(this.fetch8()));
    else if (mod === 2) disp = BigInt(sign32(this.fetch32()));

    let address = disp;
    if (ripRelative) {
      address = u64(this.rip + disp);
    } else {
      if (base !== null) address += this.regs[base];
      if (index !== null) address += this.regs[index] * BigInt(scale);
      address = u64(address);
    }
    return { mod, reg, rm, isReg: false, ea: address };
  }

  /** @param {{isReg: boolean, rm: number, ea: bigint|null}} m */
  ea(m) {
    if (m.isReg) throw new EmulatorError('internal: register operand has no address');
    return m.ea;
  }

  getReg(index, size) {
    if (size === 1) {
      if (!this.rex.present && index >= 4 && index <= 7) {
        return (this.regs[index - 4] >> 8n) & 0xffn;
      }
      return this.regs[index] & 0xffn;
    }
    if (size === 2) return this.regs[index] & 0xffffn;
    if (size === 4) return this.regs[index] & MASK32;
    return this.regs[index];
  }

  setReg(index, size, value) {
    const v = BigInt.asUintN(64, BigInt(value));
    if (size === 1) {
      if (!this.rex.present && index >= 4 && index <= 7) {
        const old = this.regs[index - 4];
        this.regs[index - 4] = u64((old & ~0xff00n) | ((v & 0xffn) << 8n));
      } else {
        this.regs[index] = u64((this.regs[index] & ~0xffn) | (v & 0xffn));
      }
      return;
    }
    if (size === 2) {
      this.regs[index] = u64((this.regs[index] & ~0xffffn) | (v & 0xffffn));
      return;
    }
    if (size === 4) {
      this.regs[index] = v & MASK32; // 32-bit writes zero-extend
      return;
    }
    this.regs[index] = v;
  }

  readMem(address, size) {
    if (size === 1) return BigInt(this.memory.read8(address));
    if (size === 2) return BigInt(this.memory.read16(address));
    if (size === 4) return BigInt(this.memory.read32(address));
    return this.memory.read64(address);
  }

  writeMem(address, size, value) {
    const v = BigInt.asUintN(64, BigInt(value));
    if (size === 1) this.memory.write8(address, Number(v & 0xffn));
    else if (size === 2) this.memory.write16(address, Number(v & 0xffffn));
    else if (size === 4) this.memory.write32(address, Number(v & MASK32));
    else this.memory.write64(address, v);
  }

  readRM(m, size) {
    return m.isReg ? this.getReg(m.rm, size) : this.readMem(m.ea, size);
  }

  writeRM(m, size, value) {
    if (m.isReg) this.setReg(m.rm, size, value);
    else this.writeMem(m.ea, size, value);
  }

  lowMask(size) {
    return (1n << BigInt(size * 8)) - 1n;
  }

  setFlagsSub(a, b, result, size) {
    const mask = this.lowMask(size);
    const sign = 1n << BigInt(size * 8 - 1);
    const ua = a & mask;
    const ub = b & mask;
    const ur = result & mask;
    this.flags.cf = ua < ub;
    this.flags.zf = ur === 0n;
    this.flags.sf = (ur & sign) !== 0n;
    this.flags.of = ((ua ^ ub) & (ua ^ ur) & sign) !== 0n;
    this.flags.pf = parity(ur);
    this.flags.af = ((ua ^ ub ^ ur) & 0x10n) !== 0n;
  }

  setFlagsAdd(a, b, result, size) {
    const mask = this.lowMask(size);
    const sign = 1n << BigInt(size * 8 - 1);
    const ua = a & mask;
    const ub = b & mask;
    const ur = result & mask;
    this.flags.cf = (ua + ub) > mask;
    this.flags.zf = ur === 0n;
    this.flags.sf = (ur & sign) !== 0n;
    this.flags.of = ((~(ua ^ ub) & (ua ^ ur) & sign)) !== 0n;
    this.flags.pf = parity(ur);
    this.flags.af = ((ua ^ ub ^ ur) & 0x10n) !== 0n;
  }

  setFlagsLogic(result, size) {
    const mask = this.lowMask(size);
    const sign = 1n << BigInt(size * 8 - 1);
    const ur = result & mask;
    this.flags.cf = false;
    this.flags.of = false;
    this.flags.zf = ur === 0n;
    this.flags.sf = (ur & sign) !== 0n;
    this.flags.pf = parity(ur);
    this.flags.af = false;
  }

  add(a, b, size) {
    const mask = this.lowMask(size);
    const result = (a + b) & mask;
    this.setFlagsAdd(a, b, result, size);
    return result;
  }

  sub(a, b, size) {
    const mask = this.lowMask(size);
    const result = (a - b) & mask;
    this.setFlagsSub(a, b, result, size);
    return result;
  }

  logic(op, a, b, size) {
    const mask = this.lowMask(size);
    let result;
    if (op === 'and') result = (a & b) & mask;
    else if (op === 'or') result = (a | b) & mask;
    else result = (a ^ b) & mask;
    this.setFlagsLogic(result, size);
    return result;
  }

  cond(cc) {
    const f = this.flags;
    switch (cc & 0xf) {
      case 0x0: return f.of;
      case 0x1: return !f.of;
      case 0x2: return f.cf;
      case 0x3: return !f.cf;
      case 0x4: return f.zf;
      case 0x5: return !f.zf;
      case 0x6: return f.cf || f.zf;
      case 0x7: return !f.cf && !f.zf;
      case 0x8: return f.sf;
      case 0x9: return !f.sf;
      case 0xa: return f.pf;
      case 0xb: return !f.pf;
      case 0xc: return f.sf !== f.of;
      case 0xd: return f.sf === f.of;
      case 0xe: return f.zf || f.sf !== f.of;
      case 0xf: return !f.zf && f.sf === f.of;
      default: return false;
    }
  }

  push(value) {
    this.regs[4] = u64(this.regs[4] - 8n);
    this.memory.write64(this.regs[4], u64(value));
  }

  pop() {
    const value = this.memory.read64(this.regs[4]);
    this.regs[4] = u64(this.regs[4] + 8n);
    return value;
  }

  branch(target) {
    this.rip = u64(target);
    if (this.rip === this.returnSentinel) {
      this.halted = true;
      this.exitStatus = this.regs[0];
    }
  }

  callTarget(target, returnAddress) {
    if (this.env.isService(Number(target))) {
      // Firmware is not executed instruction-by-instruction: push the return
      // address so the Microsoft x64 stack layout (shadow space + arguments)
      // is correct while the service runs, then discard it ourselves because
      // RIP already points at the instruction after the call.
      this.push(returnAddress);
      try {
        this.env.invoke(Number(target), this);
      } finally {
        this.pop();
      }
      return;
    }
    this.push(returnAddress);
    this.branch(target);
  }

  jcc(cc, target) {
    if (this.cond(cc)) this.branch(target);
  }

  executeOpcode(op) {
    switch (op) {
      case 0x01: this.aluReg('add', false); return;
      case 0x03: this.aluReg('add', true); return;
      case 0x09: this.aluReg('or', false); return;
      case 0x0b: this.aluReg('or', true); return;
      case 0x21: this.aluReg('and', false); return;
      case 0x23: this.aluReg('and', true); return;
      case 0x29: this.aluReg('sub', false); return;
      case 0x2b: this.aluReg('sub', true); return;
      case 0x31: this.aluReg('xor', false); return;
      case 0x33: this.aluReg('xor', true); return;
      case 0x39: this.aluReg('cmp', false); return;
      case 0x3b: this.aluReg('cmp', true); return;
      case 0x84: this.testReg(1); return;
      case 0x85: this.testReg(this.opSize()); return;
      case 0x88: this.movRegToRM(1); return;
      case 0x89: this.movRegToRM(this.opSize()); return;
      case 0x8a: this.movRMToReg(1); return;
      case 0x8b: this.movRMToReg(this.opSize()); return;
      case 0x8d: {
        const m = this.readModRM();
        this.setReg(m.reg, this.opSize(), this.ea(m));
        return;
      }
      case 0x90: return;
      case 0x98: {
        if (this.rex.w) this.regs[0] = u64(BigInt.asIntN(32, this.regs[0] & MASK32));
        else this.regs[0] = u64(BigInt.asIntN(16, this.regs[0] & 0xffffn) & MASK32);
        return;
      }
      case 0x99: {
        if (this.rex.w) {
          this.regs[2] = s64(this.regs[0]) < 0n ? MASK64 : 0n;
        } else {
          const v = BigInt.asIntN(32, this.regs[0] & MASK32);
          this.regs[2] = v < 0n ? MASK32 : 0n;
        }
        return;
      }
      case 0x50: case 0x51: case 0x52: case 0x53:
      case 0x54: case 0x55: case 0x56: case 0x57: {
        const reg = (op - 0x50) | (this.rex.b ? 8 : 0);
        this.push(this.regs[reg]);
        return;
      }
      case 0x58: case 0x59: case 0x5a: case 0x5b:
      case 0x5c: case 0x5d: case 0x5e: case 0x5f: {
        const reg = (op - 0x58) | (this.rex.b ? 8 : 0);
        this.regs[reg] = this.pop();
        return;
      }
      case 0x63: {
        const m = this.readModRM();
        const v = BigInt.asIntN(32, this.readRM(m, 4));
        this.setReg(m.reg, 8, v);
        return;
      }
      case 0x68: this.push(this.fetchImm(this.rex.w ? 4 : this.opSize())); return;
      case 0x6a: this.push(BigInt(sign8(this.fetch8()))); return;
      case 0x69: this.imulImm(false); return;
      case 0x6b: this.imulImm(true); return;
      case 0x70: case 0x71: case 0x72: case 0x73:
      case 0x74: case 0x75: case 0x76: case 0x77:
      case 0x78: case 0x79: case 0x7a: case 0x7b:
      case 0x7c: case 0x7d: case 0x7e: case 0x7f: {
        const cc = op & 0xf;
        const rel = BigInt(sign8(this.fetch8()));
        this.jcc(cc, u64(this.rip + rel));
        return;
      }
      case 0x80: this.group1(1, true); return;
      case 0x81: this.group1(this.opSize(), false); return;
      case 0x83: this.group1(this.opSize(), true); return;
      case 0xa4: this.repMovs(1); return;
      case 0xa5: this.repMovs(this.opSize()); return;
      case 0xaa: this.repStos(1); return;
      case 0xab: this.repStos(this.opSize()); return;
      case 0xb0: case 0xb1: case 0xb2: case 0xb3:
      case 0xb4: case 0xb5: case 0xb6: case 0xb7: {
        const reg = (op - 0xb0) | (this.rex.b ? 8 : 0);
        this.setReg(reg, 1, BigInt(this.fetch8()));
        return;
      }
      case 0xb8: case 0xb9: case 0xba: case 0xbb:
      case 0xbc: case 0xbd: case 0xbe: case 0xbf: {
        const reg = (op - 0xb8) | (this.rex.b ? 8 : 0);
        this.setReg(reg, this.rex.w ? 8 : 4, this.rex.w ? this.fetch64() : BigInt(this.fetch32()));
        return;
      }
      case 0xc1: this.shiftImm(); return;
      case 0xc3: this.branch(this.pop()); return;
      case 0xc6: this.movImmToRM(1, true); return;
      case 0xc7: this.movImmToRM(this.opSize(), false); return;
      case 0xcc: throw this.error('int3 breakpoint');
      case 0xd1: this.shiftOne(); return;
      case 0xd3: this.shiftCL(); return;
      case 0xe8: {
        const rel = BigInt(sign32(this.fetch32()));
        this.callTarget(u64(this.rip + rel), this.rip);
        return;
      }
      case 0xe9: {
        const rel = BigInt(sign32(this.fetch32()));
        this.branch(u64(this.rip + rel));
        return;
      }
      case 0xeb: {
        const rel = BigInt(sign8(this.fetch8()));
        this.branch(u64(this.rip + rel));
        return;
      }
      case 0xf4: this.halted = true; return;
      case 0xf6: this.group3(1); return;
      case 0xf7: this.group3(this.opSize()); return;
      case 0xfc: return; // cld
      case 0xfe: this.group4(1); return;
      case 0xff: this.group5(); return;
      case 0x0f: this.execute0f(this.fetch8()); return;
      default:
        throw this.error(`unknown opcode 0x${op.toString(16)}`);
    }
  }

  execute0f(op) {
    switch (op) {
      case 0x01: {
        // XGETBV. The owned emulator exposes no extended register state, so
        // XCR0 reads as zero and the runtime stays on its scalar memory paths.
        const m = this.readModRM();
        if (m.reg !== 2) throw this.error(`unsupported 0F 01 /${m.reg}`);
        this.regs[0] = 0n;
        return;
      }
      case 0x05: {
        if (!this.env || typeof this.env.syscall !== 'function') {
          throw this.error('syscall is not available in this environment');
        }
        // SYSCALL saves the return RIP in RCX and RFLAGS in R11. R10 remains
        // the fourth argument register, so do not overwrite it.
        this.regs[1] = this.rip;
        this.regs[11] = 0x202n;
        this.env.syscall(this);
        return;
      }
      case 0x0b: throw this.error('ud2');
      case 0x1f: this.readModRM(); return;
      case 0x40: case 0x41: case 0x42: case 0x43:
      case 0x44: case 0x45: case 0x46: case 0x47:
      case 0x48: case 0x49: case 0x4a: case 0x4b:
      case 0x4c: case 0x4d: case 0x4e: case 0x4f: {
        const m = this.readModRM();
        const size = this.opSize();
        const value = this.readRM(m, size);
        if (this.cond(op & 0xf)) this.setReg(m.reg, size, value);
        return;
      }
      case 0x80: case 0x81: case 0x82: case 0x83:
      case 0x84: case 0x85: case 0x86: case 0x87:
      case 0x88: case 0x89: case 0x8a: case 0x8b:
      case 0x8c: case 0x8d: case 0x8e: case 0x8f: {
        const cc = op & 0xf;
        const rel = BigInt(sign32(this.fetch32()));
        this.jcc(cc, u64(this.rip + rel));
        return;
      }
      case 0x90: case 0x91: case 0x92: case 0x93:
      case 0x94: case 0x95: case 0x96: case 0x97:
      case 0x98: case 0x99: case 0x9a: case 0x9b:
      case 0x9c: case 0x9d: case 0x9e: case 0x9f: {
        const m = this.readModRM();
        this.writeRM(m, 1, this.cond(op & 0xf) ? 1n : 0n);
        return;
      }
      case 0xa2: {
        // CPUID. Emulated CPUs advertise no optional features; a bare metal
        // the surrounding runtime or a future JIT can install an explicit `env.cpuid` hook.
        const leaf = this.regs[0];
        const subleaf = this.regs[1];
        if (this.env && typeof this.env.cpuid === 'function') {
          this.env.cpuid(this, leaf, subleaf);
        } else {
          this.regs[0] = 0n;
          this.regs[1] = 0n;
          this.regs[2] = 0n;
          this.regs[3] = 0n;
        }
        return;
      }
      case 0xaf: {
        const m = this.readModRM();
        const size = this.opSize();
        const a = s64(this.getReg(m.reg, size));
        const b = s64(this.readRM(m, size));
        const result = a * b;
        this.setReg(m.reg, size, result);
        this.flags.cf = this.flags.of = result < -(1n << BigInt(size * 8 - 1)) ||
          result > (1n << BigInt(size * 8 - 1)) - 1n;
        return;
      }
      case 0xb6: this.extendRM(1, false); return;
      case 0xb7: this.extendRM(2, false); return;
      case 0xb8: {
        const m = this.readModRM();
        const value = this.readRM(m, this.opSize());
        let count = 0;
        let v = value;
        while (v) { count += Number(v & 1n); v >>= 1n; }
        this.setReg(m.reg, this.opSize(), BigInt(count));
        this.flags.zf = value === 0n;
        this.flags.cf = false;
        this.flags.of = false;
        this.flags.sf = false;
        return;
      }
      case 0xbc: case 0xbd: this.bitScan(op === 0xbc); return;
      case 0xbe: this.extendRM(1, true); return;
      case 0xbf: this.extendRM(2, true); return;
      case 0xc8: case 0xc9: case 0xca: case 0xcb:
      case 0xcc: case 0xcd: case 0xce: case 0xcf: {
        const reg = (op - 0xc8) | (this.rex.b ? 8 : 0);
        const size = this.rex.w ? 8 : 4;
        let v = this.getReg(reg, size);
        let out = 0n;
        const bytes = size;
        for (let i = 0; i < bytes; i++) {
          out = (out << 8n) | (v & 0xffn);
          v >>= 8n;
        }
        this.setReg(reg, size, out);
        return;
      }
      default:
        if (this.pF2 || this.p66 || this.pF3) {
          if (this.executeSse(op)) return;
        }
        throw this.error(`unknown 0F opcode 0x${op.toString(16)}`);
    }
  }

  aluReg(kind, reverse) {
    const size = this.opSize();
    const m = this.readModRM();
    const rm = this.readRM(m, size);
    const reg = this.getReg(m.reg, size);
    const a = reverse ? reg : rm;
    const b = reverse ? rm : reg;
    let result;
    if (kind === 'add') result = this.add(a, b, size);
    else if (kind === 'sub') result = this.sub(a, b, size);
    else if (kind === 'cmp') { this.sub(a, b, size); return; }
    else result = this.logic(kind, a, b, size);
    this.writeRM(m, size, result);
  }

  testReg(size) {
    const m = this.readModRM();
    const result = this.readRM(m, size) & this.getReg(m.reg, size);
    this.setFlagsLogic(result, size);
  }

  movRegToRM(size) {
    const m = this.readModRM();
    this.writeRM(m, size, this.getReg(m.reg, size));
  }

  movRMToReg(size) {
    const m = this.readModRM();
    this.setReg(m.reg, size, this.readRM(m, size));
  }

  movImmToRM(size, byteMove) {
    const m = this.readModRM();
    if ((m.reg & 7) !== 0) throw this.error(`unsupported MOV immediate /${m.reg & 7}`);
    // C7 /0 with REX.W sign-extends a 32-bit immediate; it never reads 8 bytes.
    let imm;
    if (byteMove) imm = BigInt(this.fetch8());
    else if (size === 8) imm = BigInt(sign32(this.fetch32()));
    else imm = this.fetchImm(size);
    this.writeRM(m, size, imm);
  }

  group1(size, signExtend) {
    const m = this.readModRM();
    const op = m.reg & 7;
    let imm;
    if (signExtend) imm = BigInt(sign8(this.fetch8()));
    else if (size === 2) imm = BigInt(sign16(this.fetch16()));
    else if (size === 4) imm = BigInt(sign32(this.fetch32()));
    else imm = BigInt(sign32(this.fetch32()));
    const a = this.readRM(m, size);
    if (op === 7) { this.sub(a, imm, size); return; }
    let result;
    if (op === 0) result = this.add(a, imm, size);
    else if (op === 4) result = this.logic('and', a, imm, size);
    else if (op === 5) result = this.sub(a, imm, size);
    else if (op === 6) result = this.logic('xor', a, imm, size);
    else if (op === 1) result = this.logic('or', a, imm, size);
    else throw this.error(`unsupported group1 /${op}`);
    this.writeRM(m, size, result);
  }

  shiftImm() {
    const m = this.readModRM();
    const count = this.fetch8();
    this.doShift(m, m.reg & 7, count, this.opSize());
  }

  shiftOne() {
    const m = this.readModRM();
    this.doShift(m, m.reg & 7, 1, this.opSize());
  }

  shiftCL() {
    const m = this.readModRM();
    const count = Number(this.regs[1] & 0xffn);
    this.doShift(m, m.reg & 7, count, this.opSize());
  }

  doShift(m, kind, rawCount, size) {
    const maskBits = size === 8 ? 63 : 31;
    const count = rawCount & maskBits;
    const width = size * 8;
    const mask = this.lowMask(size);
    const value = this.readRM(m, size);
    let result = value;
    if (count === 0) return;
    if (kind === 4) { // shl
      result = (value << BigInt(count)) & mask;
      this.flags.cf = ((value >> BigInt(width - count)) & 1n) !== 0n;
    } else if (kind === 5) { // shr
      result = (value >> BigInt(count)) & mask;
      this.flags.cf = ((value >> BigInt(count - 1)) & 1n) !== 0n;
    } else if (kind === 7) { // sar
      const signed = BigInt.asIntN(width, value);
      result = BigInt.asUintN(width, signed >> BigInt(count)) & mask;
      this.flags.cf = ((signed >> BigInt(count - 1)) & 1n) !== 0n;
    } else if (kind === 1) { // ror
      const c = BigInt(count);
      result = ((value >> c) | (value << BigInt(width - count))) & mask;
      this.flags.cf = (result >> BigInt(width - 1)) & 1n ? true : false;
    } else if (kind === 0) { // rol
      const c = BigInt(count);
      result = ((value << c) | (value >> BigInt(width - count))) & mask;
      this.flags.cf = result & 1n ? true : false;
    } else {
      throw this.error(`unsupported shift /${kind}`);
    }
    this.flags.zf = result === 0n;
    this.flags.sf = (result & (1n << BigInt(width - 1))) !== 0n;
    this.flags.pf = parity(result);
    this.flags.of = count === 1 ? this.flags.cf : false;
    this.writeRM(m, size, result);
  }

  group3(size) {
    const m = this.readModRM();
    const op = m.reg & 7;
    if (op === 0) {
      const imm = this.fetchImm(size);
      this.setFlagsLogic(this.readRM(m, size) & imm, size);
      return;
    }
    if (op === 2) { // not
      this.writeRM(m, size, ~this.readRM(m, size) & this.lowMask(size));
      return;
    }
    if (op === 3) { // neg
      const v = this.readRM(m, size);
      const r = this.sub(0n, v, size);
      this.writeRM(m, size, r);
      return;
    }
    if (op === 4 || op === 5) { // mul / imul one-operand
      const v = this.readRM(m, size);
      const a = this.getReg(0, size);
      let product;
      if (op === 4) product = a * v;
      else product = s64(BigInt.asIntN(size * 8, a)) * s64(BigInt.asIntN(size * 8, v));
      const mask = this.lowMask(size);
      const low = product & mask;
      const high = (product >> BigInt(size * 8)) & mask;
      this.setReg(0, size, low);
      this.setReg(2, size, high);
      this.flags.cf = this.flags.of = high !== 0n && high !== mask;
      return;
    }
    if (op === 6 || op === 7) { // div / idiv
      this.divide(m, size, op === 7);
      return;
    }
    throw this.error(`unsupported group3 /${op}`);
  }

  divide(m, size, signed) {
    const divisor = this.readRM(m, size);
    if (divisor === 0n) throw this.error('division by zero');
    const width = size * 8;
    const low = this.getReg(0, size);
    const high = this.getReg(2, size);
    const dividendBits = (high << BigInt(width)) | low;
    let quotient;
    let remainder;
    if (signed) {
      const dividend = BigInt.asIntN(width * 2, dividendBits);
      const d = BigInt.asIntN(width, divisor);
      quotient = dividend / d;
      remainder = dividend % d;
    } else {
      const dividend = BigInt.asUintN(width * 2, dividendBits);
      quotient = dividend / divisor;
      remainder = dividend % divisor;
    }
    this.setReg(0, size, quotient);
    this.setReg(2, size, remainder);
  }

  group4(size) {
    const m = this.readModRM();
    const op = m.reg & 7;
    if (op > 1) throw this.error(`unsupported group4 /${op}`);
    const v = this.readRM(m, size);
    const result = op === 0 ? (v + 1n) & this.lowMask(size) : (v - 1n) & this.lowMask(size);
    this.writeRM(m, size, result);
    this.setFlagsAdd(v, op === 0 ? 1n : this.lowMask(size), result, size);
    if (op !== 0) this.setFlagsSub(v, 1n, result, size);
  }

  group5() {
    const m = this.readModRM();
    const op = m.reg & 7;
    const target = this.readRM(m, 8);
    if (op === 2) { // call
      this.callTarget(target, this.rip);
      return;
    }
    if (op === 4) { // jmp
      if (this.env.isService(Number(target))) {
        throw this.error(`firmware service 0x${target.toString(16)} called without a return address`);
      }
      this.branch(target);
      return;
    }
    if (op === 6) { this.push(target); return; }
    if (op === 0 || op === 1) {
      const v = this.readRM(m, 8);
      const result = op === 0 ? (v + 1n) & MASK64 : (v - 1n) & MASK64;
      this.writeRM(m, 8, result);
      if (op === 0) this.setFlagsAdd(v, 1n, result, 8);
      else this.setFlagsSub(v, 1n, result, 8);
      return;
    }
    throw this.error(`unsupported group5 /${op}`);
  }

  imulImm(is8) {
    const m = this.readModRM();
    const size = this.opSize();
    let imm;
    if (is8) imm = BigInt(sign8(this.fetch8()));
    else if (size === 8) imm = BigInt(sign32(this.fetch32()));
    else imm = this.fetchImm(size);
    const result = s64(this.readRM(m, size)) * s64(imm);
    this.setReg(m.reg, size, result);
  }

  extendRM(sourceSize, signed) {
    const m = this.readModRM();
    let v = this.readRM(m, sourceSize);
    if (signed) v = BigInt.asIntN(sourceSize * 8, v);
    this.setReg(m.reg, this.opSize(), v);
  }

  bitScan(forward) {
    const m = this.readModRM();
    const size = this.opSize();
    const v = this.readRM(m, size);
    this.flags.zf = v === 0n;
    if (v === 0n) return;
    const bits = BigInt.asUintN(size * 8, v);
    let index = 0;
    if (forward) {
      while (((bits >> BigInt(index)) & 1n) === 0n) index++;
    } else {
      index = size * 8 - 1;
      while (((bits >> BigInt(index)) & 1n) === 0n) index--;
    }
    this.setReg(m.reg, size, BigInt(index));
  }

  repMovs(size) {
    const count = this.pF3 ? Number(this.regs[1]) : 1;
    for (let i = 0; i < count; i++) {
      const v = this.readMem(this.regs[6], size);
      this.writeMem(this.regs[7], size, v);
      this.regs[6] = u64(this.regs[6] + BigInt(size));
      this.regs[7] = u64(this.regs[7] + BigInt(size));
    }
    if (this.pF3) this.regs[1] = 0n;
  }

  repStos(size) {
    const count = this.pF3 ? Number(this.regs[1]) : 1;
    const value = this.getReg(0, size);
    for (let i = 0; i < count; i++) {
      this.writeMem(this.regs[7], size, value);
      this.regs[7] = u64(this.regs[7] + BigInt(size));
    }
    if (this.pF3) this.regs[1] = 0n;
  }

  /** Scalar SSE, called with the second opcode byte after 0F. */
  executeSse(op) {
    const m = this.readModRM();
    const double = this.pF2;
    if (op === 0x10) { // movsd/movss
      if (this.pF2) {
        const bits = m.isReg ? this.xmm[m.rm] : this.memory.read64(m.ea);
        this.xmm[m.reg] = bits;
        return true;
      }
      if (this.pF3) {
        const bits = m.isReg ? (this.xmm[m.rm] & MASK32) : BigInt(this.memory.read32(m.ea));
        this.xmm[m.reg] = bits;
        return true;
      }
      return false;
    }
    if (op === 0x11) { // movsd/movss store
      if (this.pF2) {
        const bits = this.xmm[m.reg];
        if (m.isReg) this.xmm[m.rm] = bits;
        else this.memory.write64(m.ea, bits);
        return true;
      }
      if (this.pF3) {
        const bits = this.xmm[m.reg] & MASK32;
        if (m.isReg) this.xmm[m.rm] = bits;
        else this.memory.write32(m.ea, Number(bits));
        return true;
      }
      return false;
    }
    if (op === 0x28 || op === 0x29) { // movaps/movapd low half
      if (op === 0x28) {
        const bits = m.isReg ? this.xmm[m.rm] : this.memory.read64(m.ea);
        this.xmm[m.reg] = bits;
      } else {
        const bits = this.xmm[m.reg];
        if (m.isReg) this.xmm[m.rm] = bits;
        else this.memory.write64(m.ea, bits);
      }
      return true;
    }
    if (op === 0x2a && double) { // cvtsi2sd
      const size = this.rex.w ? 8 : 4;
      const value = BigInt.asIntN(size * 8, this.readRM(m, size));
      this.xmm[m.reg] = this.doubleBits(Number(value));
      return true;
    }
    if (op === 0x2c && double) { // cvttsd2si
      const value = Math.trunc(this.doubleValue(this.xmm[m.rm]));
      const size = this.rex.w ? 8 : 4;
      this.setReg(m.reg, size, BigInt.asIntN(size * 8, BigInt(value)));
      return true;
    }
    if ((op === 0x2e || op === 0x2f) && this.p66) { // ucomisd/comisd
      const a = this.doubleValue(this.xmm[m.reg]);
      const b = this.doubleValue(m.isReg ? this.xmm[m.rm] : this.memory.read64(m.ea));
      this.compareDouble(a, b);
      return true;
    }
    if (op === 0x57 && this.p66) { // xorpd
      const b = m.isReg ? this.xmm[m.rm] : this.memory.read64(m.ea);
      this.xmm[m.reg] = this.xmm[m.reg] ^ b;
      return true;
    }
    if (double && (op === 0x58 || op === 0x59 || op === 0x5c || op === 0x5e)) {
      const a = this.doubleValue(this.xmm[m.reg]);
      const b = this.doubleValue(m.isReg ? this.xmm[m.rm] : this.memory.read64(m.ea));
      let r;
      if (op === 0x58) r = a + b;
      else if (op === 0x59) r = a * b;
      else if (op === 0x5c) r = a - b;
      else r = a / b;
      this.xmm[m.reg] = this.doubleBits(r);
      return true;
    }
    if (op === 0x6e && this.p66) { // movd/movq xmm, r/m
      const size = this.rex.w ? 8 : 4;
      this.xmm[m.reg] = this.readRM(m, size);
      return true;
    }
    if (op === 0x7e && this.p66) { // movd/movq r/m, xmm
      const size = this.rex.w ? 8 : 4;
      this.writeRM(m, size, this.xmm[m.reg]);
      return true;
    }
    return false;
  }

  compareDouble(a, b) {
    this.flags.cf = false;
    this.flags.pf = false;
    this.flags.zf = false;
    this.flags.of = false;
    this.flags.sf = false;
    this.flags.af = false;
    if (Number.isNaN(a) || Number.isNaN(b)) {
      this.flags.cf = true;
      this.flags.pf = true;
      this.flags.zf = true;
      return;
    }
    if (a < b) this.flags.cf = true;
    else if (a === b) this.flags.zf = true;
  }

  doubleValue(bits) {
    this._data.setBigUint64(0, BigInt.asUintN(64, bits), true);
    return this._data.getFloat64(0, true);
  }

  doubleBits(value) {
    this._data.setFloat64(0, value, true);
    return this._data.getBigUint64(0, true);
  }

  error(message) {
    let bytes = null;
    try {
      bytes = this.memory.readBytes(this.lastPc, 15);
    } catch {
      bytes = null;
    }
    const extra = bytes ? ` [${hexBytes(bytes)}]` : '';
    return new EmulatorError(`${message}${extra}`, {
      arch: this.arch, pc: this.lastPc, bytes,
    });
  }
}

/** @param {number} v */
function sign16(v) {
  return v & 0x8000 ? v - 0x10000 : v;
}
