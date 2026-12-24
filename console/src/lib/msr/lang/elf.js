/**
 * ELF64 writer for static Linux executables, shared by every backend.
 *
 * Layout: two PT_LOAD segments, text mapped R+X at 0x400000 and a data segment
 * mapped R+W immediately after it. No interpreter, no dynamic linker, no
 * section headers: the kernel only needs the program headers. The only
 * architecture-specific byte is e_machine.
 */

const PAGE = 0x1000;
const TEXT_VADDR = 0x400000;
const TEXT_OFFSET = 0x1000;
const EHDR_SIZE = 64;
const PHDR_SIZE = 56;
const PHNUM = 2;

/** Absolute vaddr of the first instruction of .text (Asm base). */
export const TEXT_BASE = TEXT_VADDR + TEXT_OFFSET;

const align = (n, a) => (n + a - 1) & ~(a - 1);

/**
 * @param {{
 *   text: Buffer,
 *   data: Buffer,
 *   entry: number,   // absolute vaddr
 *   entryOffset: number, // byte offset of entry inside text
 *   base?: number,
 *   textOffset?: number,
 *   machine: number, // ELF e_machine value
 *   bssSize?: number, // zero-filled bytes after the data segment
 *   heap?: { metaOff: number, bytes: number }, // BSS bump-arena metadata
 * }} input
 * @returns {{ image: Buffer, entry: number, textVaddr: number, dataVaddr: number }}
 */
export function writeElf64({
  text, data, entry, entryOffset,
  base = TEXT_VADDR, textOffset = TEXT_OFFSET, machine,
  bssSize = 0,
  heap,
}) {
  // Keep text at a fixed vaddr; place data on the next page boundary so
  // p_vaddr - p_offset stays page-congruent for the loader.
  const textVaddr = base + textOffset;
  const dataOffset = align(textOffset + text.length, PAGE);
  const dataVaddr = base + dataOffset;
  // Bump-allocating heap: an arena hanging off the data segment's tail as a
  // standard BSS extension (p_memsz > p_filesz — the kernel zero-fills the
  // difference). Two 8-byte constants in the file image — {bump, end} — are
  // patched here, so __malloc never needs a runtime initializer. Zero bytes
  // disables the arena and __malloc falls back to mmap for every request.
  // The arena starts on an 8-byte boundary past the last data byte (block
  // headers and payload pointers must be aligned for ldr/str on arm64); the
  // segment's memsz extends to the arena's end so the mapping covers it.
  const heapBytes = heap ? Math.max(heap.bytes | 0, 0) : 0;
  const bssBytes = Math.max(bssSize | 0, 0);
  const arenaBase = dataVaddr + align(data.length, 8) + bssBytes;
  const arenaMemTail = align(data.length, 8) + bssBytes + heapBytes;
  const dataMemSize = Math.max(data.length, 1) + bssBytes;
  const total = dataOffset + Math.max(data.length, 1);

  const image = Buffer.alloc(total);
  let o = 0;

  // e_ident
  image.writeUInt8(0x7f, o); o += 1;
  image.write('ELF', o, 'latin1'); o += 3;
  image.writeUInt8(2, o++); // ELFCLASS64
  image.writeUInt8(1, o++); // little endian
  image.writeUInt8(1, o++); // EV_CURRENT
  image.writeUInt8(0, o++); // System V ABI
  image.writeUInt8(0, o++); // ABI version
  o += 7; // padding

  image.writeUInt16LE(2, o); o += 2;        // ET_EXEC
  image.writeUInt16LE(machine, o); o += 2;  // e_machine
  image.writeUInt32LE(1, o); o += 4;        // e_version
  image.writeBigUInt64LE(BigInt(entry), o); o += 8;
  image.writeBigUInt64LE(BigInt(EHDR_SIZE), o); o += 8; // e_phoff
  image.writeBigUInt64LE(0n, o); o += 8;    // e_shoff
  image.writeUInt32LE(0, o); o += 4;        // e_flags
  image.writeUInt16LE(EHDR_SIZE, o); o += 2;
  image.writeUInt16LE(PHDR_SIZE, o); o += 2;
  image.writeUInt16LE(PHNUM, o); o += 2;
  image.writeUInt16LE(0, o); o += 2;        // e_shentsize
  image.writeUInt16LE(0, o); o += 2;        // e_shnum
  image.writeUInt16LE(0, o); o += 2;        // e_shstrndx

  // PT_LOAD #1: headers + text, RX.
  const textEnd = textOffset + text.length;
  image.writeUInt32LE(1, o); o += 4;                 // PT_LOAD
  image.writeUInt32LE(5, o); o += 4;                 // PF_R | PF_X
  image.writeBigUInt64LE(0n, o); o += 8;             // p_offset
  image.writeBigUInt64LE(BigInt(base), o); o += 8;
  image.writeBigUInt64LE(BigInt(base), o); o += 8;
  image.writeBigUInt64LE(BigInt(textEnd), o); o += 8;
  image.writeBigUInt64LE(BigInt(textEnd), o); o += 8;
  image.writeBigUInt64LE(BigInt(PAGE), o); o += 8;

  // PT_LOAD #2: data, RW. When a bump heap is configured the arena hangs off
  // the segment tail as standard BSS: p_memsz covers the extra bytes and the
  // kernel zero-fills what the file does not hold.
  image.writeUInt32LE(1, o); o += 4;
  image.writeUInt32LE(6, o); o += 4;                 // PF_R | PF_W
  image.writeBigUInt64LE(BigInt(dataOffset), o); o += 8;
  image.writeBigUInt64LE(BigInt(dataVaddr), o); o += 8;
  image.writeBigUInt64LE(BigInt(dataVaddr), o); o += 8;
  image.writeBigUInt64LE(BigInt(Math.max(data.length, 1)), o); o += 8;
  image.writeBigUInt64LE(BigInt(heapBytes > 0 ? Math.max(dataMemSize, arenaMemTail) : dataMemSize), o); o += 8;
  image.writeBigUInt64LE(BigInt(PAGE), o); o += 8;

  text.copy(image, textOffset);
  if (data.length) data.copy(image, dataOffset);

  // Patch the arena metadata {bump, end} into the file image. The arena base
  // follows the last data byte, rounded up to an 8-byte boundary; the kernel
  // zero-fills the BSS tail down to `end`, which preserves the zero-filled
  // allocator contract without any runtime initializer.
  if (heapBytes > 0) {
    image.writeBigUInt64LE(BigInt(arenaBase), dataOffset + heap.metaOff);
    image.writeBigUInt64LE(BigInt(arenaBase + heapBytes), dataOffset + heap.metaOff + 8);
  }

  return { image, entry, textVaddr, dataVaddr };
}

/**
 * Bind the shared writer to one ELF `e_machine` value. Backends and target
 * wrappers use this instead of keeping a per-architecture copy of the writer.
 *
 * @param {number} machine
 * @returns {(input: Omit<Parameters<typeof writeElf64>[0], 'machine'>) => ReturnType<typeof writeElf64>}
 */
export function writerFor(machine) {
  return (input) => writeElf64({ ...input, machine });
}
