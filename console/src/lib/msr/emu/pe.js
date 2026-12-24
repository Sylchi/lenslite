/**
 * PE32+ image loader for the UEFI emulator.
 *
 * The compiler's PE writer already produces a conventional EDK2 image. The
 * loader maps the whole `SizeOfImage` range, copies headers and section raw
 * data, and applies `IMAGE_REL_BASED_DIR64` fixups when the caller asks for a
 * load address other than the preferred image base. The section `.reloc` is
 * left in memory as well, but firmware never executes it.
 */

import {
  parsePe64,
  readPeRelocations,
  PE_MACHINE,
} from '../stdlib/uefi.js';
import { EmulatorError } from '../errors.js';

/** @param {number} machine */
export function archForMachine(machine) {
  if (machine === PE_MACHINE.X64) return 'x86_64';
  if (machine === PE_MACHINE.ARM64) return 'aarch64';
  throw new EmulatorError(`unsupported PE machine 0x${Number(machine).toString(16)}`);
}

/**
 * Load an EFI application image into memory.
 *
 * @param {import('./memory.js').Memory} memory
 * @param {Uint8Array} image
 * @param {{loadBase?: number}} [opts]
 * @returns {{
 *   pe: ReturnType<typeof parsePe64>, arch: string, base: number,
 *   entry: number, imageBase: number, delta: number, relocations: number,
 * }}
 */
export function loadPeImage(memory, image, opts = {}) {
  const pe = parsePe64(image);
  const arch = archForMachine(pe.machine);
  const base = opts.loadBase ?? pe.imageBase;
  if (!Number.isSafeInteger(base) || base < 0 || (base & 0xfff) !== 0) {
    throw new EmulatorError(`loadPeImage: base 0x${Number(base).toString(16)} is not page aligned`);
  }
  const size = Math.max(pe.sizeOfImage, pe.sizeOfHeaders, 1);
  memory.map(base, size);

  // Headers are part of the loaded image (firmware may read them back).
  const headerBytes = image.subarray(0, Math.min(pe.sizeOfHeaders, image.length));
  memory.writeBytes(base, headerBytes);

  for (const section of pe.sections) {
    if (section.rawSize === 0) continue;
    const start = section.rawPointer;
    const end = start + section.rawSize;
    if (end > image.length) {
      throw new EmulatorError(
        `PE section ${section.name} raw data runs past the file (${end} > ${image.length})`);
    }
    const target = base + section.rva;
    // VirtualSize may be smaller than RawSize; copy only what the image says
    // is live, leaving the rest of the mapped section zeroed.
    const copySize = Math.min(section.rawSize, Math.max(section.virtualSize, 1));
    memory.writeBytes(target, image.subarray(start, start + copySize));
  }

  const delta = base - pe.imageBase;
  let relocations = 0;
  if (delta !== 0) {
    const d = BigInt(delta);
    for (const rva of readPeRelocations(image)) {
      const address = base + rva;
      const value = memory.read64(address);
      memory.write64(address, BigInt.asUintN(64, value + d));
      relocations++;
    }
  }

  const entry = base + pe.entry;
  if (!memory.isMapped(entry, 1)) {
    throw new EmulatorError(
      `PE entry point 0x${entry.toString(16)} is outside the loaded image`);
  }

  return {
    pe, arch, base, entry,
    imageBase: pe.imageBase,
    delta,
    relocations,
  };
}
