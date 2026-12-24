/**
 * Public entry point for the owned in-process emulators.
 *
 * `runUefiImage` loads a PE32+ EFI application produced by the compiler, builds
 * the firmware tables and protocols, seeds the ABI registers exactly the way
 * firmware calls an application entry point, and runs until the image exits or
 * returns. `runElfImage` loads a static Linux ELF and executes it with the
 * owned syscall environment. Both are test oracles for generated images, not
 * virtual machines for arbitrary firmware or operating systems.
 *
 * The result exposes the observable runtime surface: UART bytes, ConOut text,
 * stdout/stderr, the GOP framebuffer, and the raw `Memory`/CPU objects for
 * deeper assertions.
 */

import '../stdlib/libm.js';
import { utf8Encode } from '../stdlib/bytes.js';
import { Memory } from './memory.js';
import { loadPeImage } from './pe.js';
import { loadElf64 } from './elf.js';
import { UefiEnvironment } from './uefi.js';
import { LinuxEnvironment } from './linux.js';
import { X86Cpu } from './x86_64.js';
import { Arm64Cpu } from './aarch64.js';
import { RiscvCpu } from './riscv64.js';
import { EmulatorError } from '../errors.js';

export { EmulatorError, hexBytes } from '../errors.js';
export { Memory } from './memory.js';
export { loadPeImage, archForMachine } from './pe.js';
export { loadElf64, archForMachine as elfArchForMachine } from './elf.js';
export { UefiEnvironment, SERVICE_BASE } from './uefi.js';
export { LinuxEnvironment } from './linux.js';
export { X86Cpu } from './x86_64.js';
export { Arm64Cpu } from './aarch64.js';
export { RiscvCpu } from './riscv64.js';

/**
 * Run one EFI application image.
 *
 * @param {Uint8Array|ArrayBuffer} imageBytes
 * @param {{
 *   loadBase?: number,
 *   width?: number,
 *   height?: number,
 *   serial?: boolean,
 *   gop?: boolean,
 *   maxSteps?: number,
 *   heapBase?: number,
 *   stackBase?: number,
 *   stackSize?: number,
 *   frameBufferBase?: number,
 * }} [options]
 * @returns {{
 *   status: bigint,
 *   exitStatus: bigint,
 *   arch: string,
 *   uart: string,
 *   uartBytes: Uint8Array,
 *   conOut: string,
 *   halted: boolean,
 *   steps: number,
 *   env: UefiEnvironment,
 *   cpu: X86Cpu|Arm64Cpu,
 *   memory: Memory,
 *   loaded: ReturnType<typeof loadPeImage>,
 *   pixel(x: number, y: number): number[],
 *   pixelWord(x: number, y: number): number,
 *   framebufferRGBA(): Uint8Array,
 * }}
 */
export function runUefiImage(imageBytes, options = {}) {
  const image = imageBytes instanceof Uint8Array
    ? imageBytes : new Uint8Array(imageBytes);
  const memory = new Memory();
  const loaded = loadPeImage(memory, image, { loadBase: options.loadBase });

  const env = new UefiEnvironment({
    arch: loaded.arch,
    memory,
    width: options.width,
    height: options.height,
    serial: options.serial,
    gop: options.gop,
    heapBase: options.heapBase,
    stackBase: options.stackBase,
    stackSize: options.stackSize,
    frameBufferBase: options.frameBufferBase,
  });

  const cpu = loaded.arch === 'x86_64'
    ? new X86Cpu(memory, env, { entry: loaded.entry, maxSteps: options.maxSteps })
    : new Arm64Cpu(memory, env, { entry: loaded.entry, maxSteps: options.maxSteps });

  // Firmware ABI registers at the application entry point.
  if (loaded.arch === 'x86_64') {
    cpu.regs[1] = BigInt(env.imageHandle);   // RCX = ImageHandle
    cpu.regs[2] = BigInt(env.systemTable);   // RDX = SystemTable
  } else {
    cpu.x[0] = BigInt(env.imageHandle);      // X0 = ImageHandle
    cpu.x[1] = BigInt(env.systemTable);      // X1 = SystemTable
  }

  let status;
  try {
    status = cpu.run();
  } catch (err) {
    if (err instanceof EmulatorError) {
      err.message = `${err.message}\n  steps=${cpu.steps} arch=${loaded.arch}`;
      throw err;
    }
    throw err;
  }

  return {
    status: BigInt.asUintN(64, status),
    exitStatus: cpu.exitStatus,
    arch: loaded.arch,
    uart: env.uart,
    uartBytes: env.uartBytes,
    conOut: env.conOut,
    halted: cpu.halted,
    steps: cpu.steps,
    env,
    cpu,
    memory,
    loaded,
    pixel: (x, y) => env.pixel(x, y),
    pixelWord: (x, y) => env.pixelWord(x, y),
    framebufferRGBA: () => env.framebufferRGBA(),
  };
}

/**
 * Seed the initial Linux process stack: argc, argv pointers, a NULL
 * terminator and the argument strings. The stack itself is mapped by
 * `LinuxEnvironment`; this only publishes the ABI words the entry stub reads.
 * @param {Memory} memory
 * @param {any} cpu
 * @param {string} arch
 * @param {number} stackBase
 * @param {number} stackSize
 * @param {string[]} argv
 */
function seedProcessStack(memory, cpu, arch, stackBase, stackSize, argv) {
  const args = argv.length ? argv.map(String) : ['msr'];
  const top = stackBase + stackSize;
  const sp = top - 256;
  let cursor = sp + (args.length + 2) * 8;
  const pointers = [];
  for (const arg of args) {
    const bytes = utf8Encode(arg);
    memory.writeBytes(cursor, bytes);
    memory.write8(cursor + bytes.length, 0);
    pointers.push(BigInt(cursor));
    cursor += bytes.length + 1;
  }
  memory.write64(BigInt(sp), BigInt(args.length));
  for (let index = 0; index < pointers.length; index += 1) {
    memory.write64(BigInt(sp + (index + 1) * 8), pointers[index]);
  }
  memory.write64(BigInt(sp + (pointers.length + 1) * 8), 0n);
  if (arch === 'x86_64') {
    cpu.regs[4] = BigInt(sp);
    memory.write64(BigInt(sp - 8), cpu.returnSentinel);
  } else if (arch === 'aarch64') {
    cpu.sp = BigInt(sp);
  } else {
    cpu.regs[2] = BigInt(sp);
  }
}

/**
 * Run one static Linux ELF image in the owned emulator.
 *
 * The result shape matches `lib/platform/child.ms#runImage` so backend tests
 * can replace spawning an external process with this call without changing their assertions.
 *
 * @param {Uint8Array|ArrayBuffer} imageBytes
 * @param {{argv?: string[], stackBase?: number, stackSize?: number,
 *          mmapBase?: number, maxSteps?: number, services?: any}} [options]
 */
export function runElfImage(imageBytes, options = {}) {
  const memory = new Memory();
  const loaded = loadElf64(memory, imageBytes);
  const env = new LinuxEnvironment({
    arch: loaded.arch,
    memory,
    stackBase: options.stackBase,
    stackSize: options.stackSize,
    mmapBase: options.mmapBase,
    services: options.services,
  });
  const opts = { entry: loaded.entry, maxSteps: options.maxSteps };
  const cpu = loaded.arch === 'x86_64'
    ? new X86Cpu(memory, env, opts)
    : loaded.arch === 'aarch64'
      ? new Arm64Cpu(memory, env, opts)
      : new RiscvCpu(memory, env, opts);
  seedProcessStack(memory, cpu, loaded.arch, env.stackBase, env.stackSize,
    options.argv || []);

  let error = null;
  try {
    cpu.run();
  } catch (err) {
    error = err;
  }
  return {
    stdout: env.stdout,
    stderr: env.stderr,
    status: env.exitStatus === null
      ? (cpu.halted ? Number(cpu.exitStatus) : null)
      : env.exitStatus,
    signal: null,
    error,
    steps: cpu.steps,
    arch: loaded.arch,
    env,
    cpu,
    memory,
    loaded,
  };
}
