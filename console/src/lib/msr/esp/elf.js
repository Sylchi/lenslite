/**
 * Minimal ELF reader for ESP image generation.
 *
 * ESP images are not ELF files: the bootloader only understands the segment
 * stream from `esp_image_format.h`. This module extracts exactly that stream
 * from a 32-bit or 64-bit little-endian ELF produced by any of the native
 * backends, using `PT_LOAD` program headers. Zero-fill (`p_memsz >
 * p_filesz`) is not stored because the ESP loader zero-initialises `.bss` from
 * its own linker symbols; callers that need it can inspect `memSize`.
 */

import { EspError } from '../errors.js';

export const ELF_MAGIC = 0x464c457f;
export const PT_LOAD = 1;

const EM_NAMES = Object.freeze({
  3: 'x86', 40: 'arm', 62: 'x86_64', 183: 'aarch64', 94: 'xtensa', 243: 'riscv',
});

/**
 * @typedef {Object} ElfSegment
 * @property {number} loadAddr  physical address the bootloader writes to
 * @property {number} vaddr
 * @property {number} paddr
 * @property {number} memSize
 * @property {number} flags
 * @property {Buffer} data
 * @property {number} offset
 */

/**
 * @param {Uint8Array|Buffer} bytes
 * @returns {{
 *   elfClass: 32|64,
 *   machine: number,
 *   machineName: string,
 *   entry: number,
 *   segments: ElfSegment[],
 * }}
 */
export function segmentsFromElf(bytes) {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (data.length < 52) throw new EspError(`ELF is ${data.length} bytes; too small`);
  if (data.readUInt32LE(0) !== ELF_MAGIC) throw new EspError('not an ELF file (bad magic)');
  const elfClass = data[4];
  if (elfClass !== 1 && elfClass !== 2) {
    throw new EspError(`unsupported ELF class ${elfClass}`);
  }
  if (data[5] !== 1) {
    throw new EspError('only little-endian ELF files are supported for ESP images');
  }
  const bits = elfClass === 2 ? 64 : 32;
  const headerSize = bits === 64 ? 64 : 52;
  if (data.length < headerSize) throw new EspError(`truncated ELF${bits} header`);

  const machine = data.readUInt16LE(18);
  const entry = bits === 64 ? Number(data.readBigUInt64LE(24)) : data.readUInt32LE(24);
  const phoff = bits === 64 ? Number(data.readBigUInt64LE(32)) : data.readUInt32LE(28);
  const phentsize = data.readUInt16LE(bits === 64 ? 54 : 42);
  const phnum = data.readUInt16LE(bits === 64 ? 56 : 44);

  const expectedEntrySize = bits === 64 ? 56 : 32;
  if (phnum > 0 && phentsize < expectedEntrySize) {
    throw new EspError(`ELF program header entry is ${phentsize} bytes; expected ${expectedEntrySize}`);
  }
  if (phoff + phnum * phentsize > data.length) {
    throw new EspError('ELF program header table is out of bounds');
  }

  /** @type {ElfSegment[]} */
  const segments = [];
  for (let i = 0; i < phnum; i++) {
    const base = phoff + i * phentsize;
    const type = data.readUInt32LE(base);
    if (type !== PT_LOAD) continue;
    let offset;
    let vaddr;
    let paddr;
    let fileSize;
    let memSize;
    let flags;
    if (bits === 64) {
      flags = data.readUInt32LE(base + 4);
      offset = Number(data.readBigUInt64LE(base + 8));
      vaddr = Number(data.readBigUInt64LE(base + 16));
      paddr = Number(data.readBigUInt64LE(base + 24));
      fileSize = Number(data.readBigUInt64LE(base + 32));
      memSize = Number(data.readBigUInt64LE(base + 40));
    } else {
      offset = data.readUInt32LE(base + 4);
      vaddr = data.readUInt32LE(base + 8);
      paddr = data.readUInt32LE(base + 12);
      fileSize = data.readUInt32LE(base + 16);
      memSize = data.readUInt32LE(base + 20);
      flags = data.readUInt32LE(base + 24);
    }
    if (fileSize === 0) continue;
    if (offset + fileSize > data.length) {
      throw new EspError(`ELF segment ${i} data is out of bounds`, { offset });
    }
    segments.push({
      // Bare-metal images are loaded at their physical address; fall back to
      // the virtual address when an ELF writer leaves p_paddr at zero.
      loadAddr: paddr !== 0 ? paddr : vaddr,
      vaddr,
      paddr,
      memSize,
      flags,
      data: data.subarray(offset, offset + fileSize),
      offset,
    });
  }
  if (segments.length === 0) {
    throw new EspError('ELF has no loadable PT_LOAD segments');
  }
  segments.sort((a, b) => a.loadAddr - b.loadAddr);
  return {
    elfClass: bits,
    machine,
    machineName: EM_NAMES[machine] ?? `em_${machine}`,
    entry,
    segments,
  };
}
