/**
 * Compiler-side adapter for the pure-JS PE32+ writer in `lib/stdlib/uefi.js`.
 *
 * The stdlib module owns the byte format so the same code can run in the
 * browser bundle and in tests. This wrapper only fixes the EFI application
 * defaults (image base, text RVA, subsystem) and keeps the import site in the
 * backends small.
 */

import {
  DEFAULT_IMAGE_BASE,
  DEFAULT_TEXT_RVA,
  EFI_APPLICATION_SUBSYSTEM,
  PE_MACHINE,
  buildPe64,
  parsePe64,
  readPeRelocations,
} from '../stdlib/uefi.js';

/** Absolute vaddr of the first instruction in a PE text section. */
export function textBaseFor(imageBase = DEFAULT_IMAGE_BASE, textRva = DEFAULT_TEXT_RVA) {
  return imageBase + textRva;
}

/**
 * Write a PE32+ EFI application.
 * @param {{
 *   text: Uint8Array, data: Uint8Array, entry: number,
 *   machine: number, imageBase?: number, textRva?: number,
 *   relocations?: number[], heap?: {metaOff:number,bytes:number}|null,
 * }} input
 * @returns {{image: Uint8Array, entry: number, textVaddr: number, dataVaddr: number}}
 */
export function writePe64(input) {
  const imageBase = input.imageBase == null ? DEFAULT_IMAGE_BASE : input.imageBase;
  const textRva = input.textRva == null ? DEFAULT_TEXT_RVA : input.textRva;
  const image = buildPe64({
    ...input,
    imageBase,
    textRva,
    subsystem: input.subsystem == null ? EFI_APPLICATION_SUBSYSTEM : input.subsystem,
  });
  const machine = input.machine == null ? PE_MACHINE.X64 : input.machine;
  return {
    image,
    entry: input.entry,
    machine,
    textVaddr: imageBase + textRva,
    dataVaddr: imageBase + nextDataRva(textRva, input.text.length),
  };
}

/** RVA of `.data`, matching `createGenerate`'s `base + align(textLen, PAGE)`. */
function nextDataRva(textRva, textLength) {
  return (textRva + Math.max(textLength, 1) + 0xfff) & ~0xfff;
}

export {
  DEFAULT_IMAGE_BASE,
  DEFAULT_TEXT_RVA,
  EFI_APPLICATION_SUBSYSTEM,
  PE_MACHINE,
  buildPe64,
  parsePe64,
  readPeRelocations,
};
