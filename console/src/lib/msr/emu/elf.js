/**
 * Minimal ELF64 loader for the owned Linux user-mode emulator.
 *
 * This is the read-only counterpart of `lib/lang/elf.js`: it accepts the
 * static ET_EXEC images the compiler emits (two PT_LOAD segments, no
 * interpreter, no relocations) and maps them into the emulator's paged address
 * space. Unknown classes, byte orders, machine types or malformed program
 * headers fail loudly instead of producing a partially loaded process.
 */

import { EmulatorError } from '../errors.js';

const PAGE = 0x1000;
const ELFCLASS64 = 2;
const ELFDATA2LSB = 1;
const EV_CURRENT = 1;
const ET_EXEC = 2;
const PT_LOAD = 1;

const alignUp = (value, alignment) => (value + alignment - 1) & ~(alignment - 1);

/** @param {number} machine ELF `e_machine` value */
export function archForMachine(machine) {
  if (machine === 62) return 'x86_64';     // EM_X86_64
  if (machine === 183) return 'aarch64';   // EM_AARCH64
  if (machine === 243) return 'riscv64';   // EM_RISCV
  throw new EmulatorError(`unsupported ELF e_machine ${machine}`);
}

/**
 * @param {import('./memory.js').Memory} memory
 * @param {Uint8Array|ArrayBuffer} imageBytes
 * @returns {{arch: string, machine: number, entry: number,
 *            segments: Array<{vaddr: number, filesz: number, memsz: number}>}}
 */
export function loadElf64(memory, imageBytes) {
  const bytes = imageBytes instanceof Uint8Array
    ? imageBytes : new Uint8Array(imageBytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fail = (message) => { throw new EmulatorError(`elf: ${message}`); };

  if (bytes.length < 64) fail('truncated ELF header');
  if (bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46) {
    fail('bad magic');
  }
  if (bytes[4] !== ELFCLASS64) fail('only ELFCLASS64 images are supported');
  if (bytes[5] !== ELFDATA2LSB) fail('only little-endian images are supported');
  if (bytes[6] !== EV_CURRENT) fail('unsupported ELF version');
  if (view.getUint16(16, true) !== ET_EXEC) fail('only ET_EXEC images are supported');

  const machine = view.getUint16(18, true);
  const arch = archForMachine(machine);
  const entry = Number(view.getBigUint64(24, true));
  const phoff = Number(view.getBigUint64(32, true));
  const phentsize = view.getUint16(54, true);
  const phnum = view.getUint16(56, true);
  if (!Number.isSafeInteger(entry) || entry < 0) fail('entry address is outside the safe range');
  if (phentsize < 56) fail('bad program header size');
  if (phnum === 0) fail('image has no program headers');
  if (phoff + phnum * phentsize > bytes.length) fail('truncated program headers');

  /** @type {Array<{vaddr: number, filesz: number, memsz: number}>} */
  const segments = [];
  for (let index = 0; index < phnum; index += 1) {
    const base = phoff + index * phentsize;
    if (view.getUint32(base, true) !== PT_LOAD) continue;
    const offset = Number(view.getBigUint64(base + 8, true));
    const vaddr = Number(view.getBigUint64(base + 16, true));
    const filesz = Number(view.getBigUint64(base + 32, true));
    const memsz = Number(view.getBigUint64(base + 40, true));
    if (![offset, vaddr, filesz, memsz].every(Number.isSafeInteger)) {
      fail('segment address or size is outside the safe range');
    }
    if (filesz > memsz) fail('PT_LOAD p_filesz exceeds p_memsz');
    if (offset + filesz > bytes.length) fail('PT_LOAD extends past the image');
    if (memsz === 0) continue;

    const start = vaddr & ~(PAGE - 1);
    memory.map(start, alignUp(vaddr + memsz, PAGE) - start);
    if (filesz > 0) {
      memory.writeBytes(vaddr, bytes.subarray(offset, offset + filesz));
    }
    if (memsz > filesz) memory.fill(vaddr + filesz, memsz - filesz, 0);
    segments.push({ vaddr, filesz, memsz });
  }

  if (!segments.length) fail('image has no PT_LOAD segments');
  if (!memory.isMapped(entry, 1)) fail('entry point is not in a mapped segment');
  return { arch, machine, entry, segments };
}
