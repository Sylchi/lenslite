/**
 * Shared source -> ELF build driver.
 *
 * Each architecture wrapper supplies its code generator, ELF writer and text
 * base; everything else (program loading, kernel-vs-user placement) is
 * identical and lives here so the backends cannot drift apart.
 *
 * This module is portable: it produces bytes and performs no I/O. Node
 * wrappers add file output (`lib/platform/adapter.ms`); browser callers
 * receive the ELF bytes directly.
 */

import { loadProgram } from './program.js';
import { linkModules } from '../link/link.js';

export { loadProgram };

const TEXT_OFFSET = 0x1000;
const KERNEL_TEXT_BASE = 0x40200000;
const KERNEL_LOAD_BASE = 0x40000000;
const KERNEL_TEXT_OFFSET = 0x80000;

/**
 * @typedef {{
 *   entryName?: string,
 *   includeDirs?: string[],
 *   defines?: Record<string, string>,
 *   permissive?: boolean,
 *   kernel?: boolean,
 *   base?: number,
 *   progress?: boolean,
 *   sources?: Map<string, string>,
 *   fs?: any,
 * }} BuildOptions
 */

/**
 * Build one architecture-specific backend.
 *
 * `machine`/`relocatable` opt into the in-memory link stage. Code generators
 * then return a relocatable module instead of finalized bytes; the shared
 * driver lays it out and applies relocations before writing the executable.
 *
 * @param {{
 *   target: string,
 *   generate: Function,
 *   writeElf64: Function,
 *   textBase: number,
 *   fs?: any,
 *   machine?: number,
 *   relocatable?: boolean,
 * }} config
 */
export function createBackend({
  target, generate, writeElf64, textBase, fs, machine, relocatable,
}) {
  return createElfLikeBackend({
    target, generate, writeImage: writeElf64, textBase, fs, machine,
    relocatable: relocatable === true && Number.isInteger(machine),
  });
}

/**
 * Shared driver for sources -> a non-ELF (currently PE32+ EFI) image.
 *
 * The code generator still receives the same text base and produces the same
 * `{text, data, entryOffset, heap}` shape as the ELF path. The only extra work
 * is translating absolute relocation records into section RVAs and passing the
 * EFI-specific defaults to the writer.
 *
 * @param {{
 *   target: string,
 *   generate: Function,
 *   writePe64: Function,
 *   imageBase: number,
 *   textRva: number,
 *   machine: number,
 *   fs?: any,
 * }} config
 */
export function createPeBackend({
  target, generate, writePe64, imageBase, textRva, machine, fs,
}) {
  const textBase = imageBase + textRva;

  /** @param {string[]} paths @param {BuildOptions} [opts] */
  function build(paths, opts = {}) {
    const program = loadProgram(paths, { fs, ...opts, target });
    const gen = generate(program, {
      base: textBase,
      entryName: opts.entryName,
      progress: opts.progress,
      strict: opts.permissive ? false : undefined,
      uefi: true,
    });
    gen.textBase = textBase;
    const dataRva = gen.dataVaddr - imageBase;
    /** @type {number[]} */
    const relocations = [];
    for (const off of gen.textRelocs || []) relocations.push(textRva + off);
    for (const off of gen.dataRelocs || []) relocations.push(dataRva + off);
    const entry = textRva + gen.entryOffset;
    const written = writePe64({
      text: gen.text,
      data: gen.data,
      entry,
      machine,
      imageBase,
      textRva,
      relocations,
      heap: gen.heap || null,
    });
    return { program, gen, pe: written.image, efi: written.image };
  }

  return { build };
}

function createElfLikeBackend({
  target, generate, writeImage, textBase, fs, machine, relocatable,
}) {
  /**
   * Compile source files to an ELF image.
   *
   * @param {string[]} paths
   * @param {BuildOptions} [opts]
   */
  function build(paths, opts = {}) {
    const program = loadProgram(paths, { fs, ...opts, target });
    const kernel = !!opts.kernel;
    const base = kernel ? (opts.base || KERNEL_TEXT_BASE) : textBase;
    const gen = generate(program, {
      base,
      entryName: opts.entryName,
      progress: opts.progress,
      strict: opts.permissive ? false : undefined,
      relocatable,
    });
    const loadBase = kernel ? (opts.base || KERNEL_LOAD_BASE) : base - TEXT_OFFSET;
    const textOffset = kernel ? KERNEL_TEXT_OFFSET : TEXT_OFFSET;
    let text = gen.text;
    let data = gen.data;
    let entryOffset = gen.entryOffset;
    let dataVaddr = gen.dataVaddr;
    let heap = gen.heap || undefined;
    let bssSize = 0;

    if (relocatable && gen.relocModule) {
      const linked = linkModules([gen.relocModule], {
        machine,
        base: loadBase,
        textOffset,
        textBase: base,
        entryName: '__start',
      });
      text = linked.text;
      data = linked.data;
      entryOffset = linked.entryOffset;
      dataVaddr = linked.dataVaddr;
      heap = linked.heap || undefined;
      bssSize = linked.bssSize;
      // Callers (CLI reporting, `.map` output and tests) consume `gen` as the
      // final image description; keep it in step with the link result.
      gen.text = text;
      gen.data = data;
      gen.entryOffset = entryOffset;
      gen.dataVaddr = dataVaddr;
      gen.textLen = linked.textSize;
      gen.dataSize = data.length;
      gen.heap = heap || null;
    }

    const entry = base + entryOffset;
    const elf = writeImage({
      text,
      data,
      entry,
      entryOffset,
      base: kernel ? loadBase : undefined,
      textOffset: kernel ? textOffset : undefined,
      bssSize,
      heap,
    });
    return { program, gen, elf: elf.image };
  }

  return { build };
}
