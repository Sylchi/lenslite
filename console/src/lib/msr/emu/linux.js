/**
 * Linux user-mode environment for the owned emulator.
 *
 * The generated ELF runtimes use raw Linux syscalls and no libc. This module
 * defines the small ABI slice those runtimes need inside the emulator: stdout
 * and stderr writes, anonymous mmap, and process exit. Anything else raises an
 * EmulatorError with the syscall number rather than returning a fabricated
 * success.
 *
 * The environment is deliberately inert: it owns no ambient clock, entropy,
 * filesystem or sockets. A caller that later needs those syscalls supplies them
 * as explicit hooks instead of letting the emulated program discover ambient
 * facts.
 */

import { EmulatorError } from '../errors.js';
import { concatBytes, utf8Decode } from '../stdlib/bytes.js';
import { SCRIPT_SYSCALL_BASE, SCRIPT_SERVICE } from '../platform/script-abi.js';

const PAGE = 0x1000;
const alignUp = (value, alignment) => (value + alignment - 1) & ~(alignment - 1);

/** Syscall numbers used by the generated Linux runtimes. */
const ABI = {
  x86_64: { write: 1, mmap: 9, exit: 60, exitGroup: 231 },
  aarch64: { write: 64, mmap: 222, exit: 93, exitGroup: 94 },
  riscv64: { write: 64, mmap: 222, exit: 93, exitGroup: 94 },
};

export class LinuxEnvironment {
  /**
   * @param {{
   *   arch: 'x86_64'|'aarch64'|'riscv64',
   *   memory: import('./memory.js').Memory,
   *   stackBase?: number,
   *   stackSize?: number,
   *   mmapBase?: number,
   *   services?: any,
   * }} opts
   */
  constructor(opts) {
    const abi = ABI[opts.arch];
    if (!abi) throw new EmulatorError(`LinuxEnvironment: unsupported arch '${opts.arch}'`);
    this.arch = opts.arch;
    this.abi = abi;
    this.memory = opts.memory;
    this.stackBase = opts.stackBase ?? 0x7fff0000;
    this.stackSize = opts.stackSize ?? 1 << 20;
    this.nextMmap = opts.mmapBase ?? 0x60000000;
    /** Owned capabilities exposed to script images; never ambient globals. */
    this.services = opts.services || null;

    /** @type {Uint8Array[]} */
    this.stdoutChunks = [];
    /** @type {Uint8Array[]} */
    this.stderrChunks = [];
    this.exitStatus = null;
    this.imageHandle = 0; // AArch64 CPU constructor parity; Linux has no firmware handle.

    this.memory.map(this.stackBase, this.stackSize);
  }

  /** Text emitted through fd 1 so far. */
  get stdout() {
    return utf8Decode(concatBytes(...this.stdoutChunks));
  }

  /** Text emitted through fd 2 so far. */
  get stderr() {
    return utf8Decode(concatBytes(...this.stderrChunks));
  }

  /** No synthetic firmware services exist in a Linux process. */
  isService() {
    return false;
  }

  invoke() {
    throw new EmulatorError('LinuxEnvironment has no firmware services');
  }

  /** @param {any} cpu */
  syscall(cpu) {
    const pc = cpu.lastPc ?? cpu.pc ?? cpu.rip;
    const args = this._args(cpu);
    const nr = Number(args.number);
    try {
      if (nr === this.abi.write) return cpu.setReturn(this._write(args[0], args[1], args[2]));
      if (nr === this.abi.mmap) {
        return cpu.setReturn(this._mmap(args[0], args[1], args[2], args[3], args[4], args[5]));
      }
      if (nr === this.abi.exit || nr === this.abi.exitGroup) {
        const status = Number(BigInt.asUintN(64, args[0]) & 0xffn);
        this.exitStatus = status;
        cpu.halt(BigInt(status));
        return undefined;
      }
      if (Number.isInteger(nr) && nr >= SCRIPT_SYSCALL_BASE &&
          nr < SCRIPT_SYSCALL_BASE + 16) {
        return cpu.setReturn(this._scriptService(nr - SCRIPT_SYSCALL_BASE, args));
      }
      throw new EmulatorError(`unimplemented Linux syscall ${nr}`, {
        arch: this.arch, pc,
      });
    } catch (err) {
      if (err instanceof EmulatorError && err.pc === null) {
        throw new EmulatorError(err.message, { arch: this.arch, pc });
      }
      throw err;
    }
  }

  /**
   * Normalise the architecture's syscall convention into
   * `{number, 0, 1, ...}`.
   * @param {any} cpu
   */
  _args(cpu) {
    if (this.arch === 'x86_64') {
      // Linux gets arguments from rdi, rsi, rdx, r10, r8, r9 and the number
      // from rax. The interpreter's logical registers are numbered rax, rcx,
      // rdx, rbx, rsp, rbp, rsi, rdi, r8-r15.
      return {
        number: cpu.regs[0],
        0: cpu.regs[7], 1: cpu.regs[6], 2: cpu.regs[2],
        3: cpu.regs[10], 4: cpu.regs[8], 5: cpu.regs[9],
      };
    }
    if (this.arch === 'riscv64') {
      // The RISC-V encoder maps logical register 8 to a7, and Linux passes
      // syscall arguments in a0-a5. These are physical RV64 register numbers.
      return {
        number: cpu.regs[17],
        0: cpu.regs[10], 1: cpu.regs[11], 2: cpu.regs[12],
        3: cpu.regs[13], 4: cpu.regs[14], 5: cpu.regs[15],
      };
    }
    // AArch64 uses x0-x5 for arguments; the syscall number is in x8 because
    // the shared code generator maps logical register 8 there.
    const registers = this.arch === 'aarch64' ? cpu.x : cpu.regs;
    return {
      number: registers[8],
      0: registers[0], 1: registers[1], 2: registers[2],
      3: registers[3], 4: registers[4], 5: registers[5],
    };
  }

  /**
   * Read one NUL-terminated string emitted by the owned script runtime.
   * @param {bigint|number} ptr
   */
  _cstring(ptr) {
    const bytes = [];
    let address = Number(ptr);
    for (let index = 0; index < 1 << 20; index += 1) {
      const byte = this.memory.readBytes(address + index, 1)[0];
      if (byte === 0) return utf8Decode(new Uint8Array(bytes));
      bytes.push(byte);
    }
    throw new EmulatorError('script service string exceeds 1 MiB');
  }

  /** @param {number} service @param {Record<number, bigint>} args */
  _scriptService(service, args) {
    const capability = this.services;
    if (!capability) throw new EmulatorError('script service has no owned capability');
    if (service === SCRIPT_SERVICE.DOCUMENT_WRITE ||
        service === SCRIPT_SERVICE.DOCUMENT_WRITELN) {
      const text = this._cstring(args[0]);
      const write = service === SCRIPT_SERVICE.DOCUMENT_WRITE
        ? capability.documentWrite : capability.documentWriteln;
      if (typeof write !== 'function') {
        throw new EmulatorError(`script service ${service} is not installed`);
      }
      write(text);
      return 0n;
    }
    if (service === SCRIPT_SERVICE.WINDOW_OPEN) {
      if (typeof capability.windowOpen !== 'function') {
        throw new EmulatorError('script service windowOpen is not installed');
      }
      capability.windowOpen(this._cstring(args[0]));
      return 0n;
    }
    throw new EmulatorError(`unknown script service ${service}`);
  }

  /** @param {bigint|number} fd @param {bigint|number} ptr @param {bigint|number} length */
  _write(fd, ptr, length) {
    const count = Number(length);
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new EmulatorError(`write: invalid length ${length}`);
    }
    if (count === 0) return 0;
    const bytes = this.memory.readBytes(Number(ptr), count);
    const target = Number(fd);
    if (target === 1) this.stdoutChunks.push(bytes);
    else if (target === 2) this.stderrChunks.push(bytes);
    else return -9n; // -EBADF
    return BigInt(count);
  }

  /**
   * Anonymous mmap. Flags and backing fields are accepted because the runtime
   * emits the full Linux signature; only private anonymous mappings are
   * meaningful here.
   */
  _mmap(addr, length, prot, flags, fd, offset) {
    const size = Number(length);
    if (!Number.isSafeInteger(size) || size <= 0) {
      throw new EmulatorError(`mmap: invalid length ${length}`);
    }
    const requested = Number(addr);
    if (!Number.isSafeInteger(requested) || requested < 0) {
      throw new EmulatorError(`mmap: invalid address ${addr}`);
    }
    if (Number(fd) !== -1 && BigInt.asIntN(64, BigInt(fd)) !== -1n) {
      throw new EmulatorError('mmap: file-backed mappings are not supported');
    }
    if (Number(offset) !== 0) {
      throw new EmulatorError('mmap: non-zero offsets are not supported');
    }
    const base = requested === 0 ? this.nextMmap : (requested & ~(PAGE - 1));
    const bytes = alignUp(size, PAGE);
    this.memory.map(base, bytes);
    if (requested === 0) this.nextMmap = base + bytes + PAGE;
    return BigInt(base);
  }
}
