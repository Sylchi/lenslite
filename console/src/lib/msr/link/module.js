/**
 * In-memory relocatable module construction.
 *
 * Code generators emit machine code and data with labels and fixups, but they
 * no longer have to know the final virtual addresses. This module converts the
 * assembler's fixup stream into a small, target-descriptive object:
 *
 *   { text, data, bssSize, symbols, relocations, entry, heap }
 *
 * The link stage (`link.js`) is the only place that assigns addresses and
 * patches relocation fields. Modules live in memory for the duration of one
 * build; nothing is written to disk as an object file.
 */

/**
 * @typedef {{
 *   name: string,
 *   section: 'text'|'data'|'bss'|'abs',
 *   offset: number,
 *   size?: number,
 *   binding?: 'local'|'global'|'weak',
 *   type?: 'func'|'object'|'section'|'notype',
 * }} ModuleSymbol
 */

/**
 * @typedef {{
 *   section: 'text'|'data',
 *   offset: number,
 *   type: string,
 *   symbol: string,
 *   addend?: number,
 * }} ModuleRelocation
 */

/**
 * @typedef {{
 *   name: string,
 *   arch: 'x86_64'|'aarch64',
 *   text: Buffer,
 *   data: Buffer,
 *   bssSize: number,
 *   symbols: ModuleSymbol[],
 *   relocations: ModuleRelocation[],
 *   entry: string,
 *   heap?: {metaOff: number, bytes: number}|null,
 * }} RelocModule
 */

/**
 * Build a module from one assembler instance.
 *
 * Numeric absolute addresses are assumed to point into this module's data
 * segment; they become relocations against the module-local `__data` symbol.
 * A numeric address outside the data segment is a code-generation bug and is
 * reported instead of being silently truncated.
 *
 * @param {{
 *   name: string,
 *   arch: 'x86_64'|'aarch64',
 *   asm: any,
 *   data: Buffer,
 *   dataBase: number,
 *   dataSymbols?: ModuleSymbol[],
 *   dataRelocations?: ModuleRelocation[],
 *   labelsAreBytes: boolean,
 *   entry: string,
 *   heap?: {metaOff: number, bytes: number}|null,
 *   bindingForLabel?: (name: string) => 'local'|'global'|'weak',
 * }} opts
 * @returns {RelocModule}
 */
export function moduleFromCodegen(opts) {
  const {
    name, arch, asm, data, dataBase, labelsAreBytes, entry,
    dataSymbols = [], dataRelocations = [], bindingForLabel,
  } = opts;
  const text = asm.toBuffer();
  const symbols = [];
  const scale = labelsAreBytes ? 1 : 4;

  for (const [label, pos] of asm.labels) {
    const binding = bindingForLabel ? bindingForLabel(label) : 'local';
    symbols.push({
      name: label,
      section: 'text',
      offset: pos * scale,
      size: 0,
      binding: binding || 'local',
      type: binding && binding !== 'local' ? 'func' : 'notype',
    });
  }

  // Every module has a local data-base symbol so numeric data references can
  // be expressed as `__data + offset` without inventing a name per allocation.
  symbols.push({
    name: '__data',
    section: 'data',
    offset: 0,
    size: data.length,
    binding: 'local',
    type: 'object',
  });
  for (const symbol of dataSymbols) {
    symbols.push({
      binding: 'global',
      type: 'object',
      ...symbol,
    });
  }

  const relocations = [];
  for (const f of asm.fixups) {
    if (arch === 'x86_64') {
      if (f.label) {
        if (f.type === 'rel32') {
          relocations.push({
            section: 'text',
            offset: f.at + f.rel,
            type: 'pc32',
            symbol: f.label,
            addend: -4,
          });
        } else if (f.type === 'abs64') {
          relocations.push({
            section: 'text',
            offset: f.at + f.rel,
            type: 'abs64',
            symbol: f.label,
            addend: 0,
          });
        } else {
          throw new Error(`link: unsupported x86-64 fixup '${f.type}'`);
        }
      } else if (f.type === 'addrnum') {
        relocations.push({
          section: 'text',
          offset: f.at + f.rel,
          type: f.len === 10 ? 'abs64' : 'abs32',
          symbol: '__data',
          addend: dataOffset(data, dataBase, f.address),
        });
      }
      continue;
    }

    // AArch64 labels are word indices; relocation offsets are byte offsets.
    if (f.type === 'b' || f.type === 'bl') {
      relocations.push({
        section: 'text',
        offset: f.at * 4,
        type: f.type === 'bl' ? 'call26' : 'jump26',
        symbol: f.label,
        addend: 0,
      });
    } else if (f.type === 'bcond' || f.type === 'cbz' || f.type === 'cbnz') {
      // B.cond, CBZ and CBNZ all carry their displacement in imm19 at bits
      // 5..23; only the opcode differs.
      relocations.push({
        section: 'text',
        offset: f.at * 4,
        type: 'condbr19',
        symbol: f.label,
        addend: 0,
      });
    } else if (f.type === 'addr') {
      relocations.push({
        section: 'text',
        offset: f.at * 4,
        type: 'adrp_page',
        symbol: f.label,
        addend: 0,
      });
      relocations.push({
        section: 'text',
        offset: (f.at + 1) * 4,
        type: 'add_lo12',
        symbol: f.label,
        addend: 0,
      });
    } else if (f.type === 'addrnum') {
      const addend = dataOffset(data, dataBase, f.address);
      relocations.push({
        section: 'text',
        offset: f.at * 4,
        type: 'adrp_page',
        symbol: '__data',
        addend,
      });
      relocations.push({
        section: 'text',
        offset: (f.at + 1) * 4,
        type: 'add_lo12',
        symbol: '__data',
        addend,
      });
    } else {
      throw new Error(`link: unsupported AArch64 fixup '${f.type}'`);
    }
  }

  for (const reloc of dataRelocations) relocations.push(reloc);

  return {
    name,
    arch,
    text,
    data,
    bssSize: 0,
    symbols,
    relocations,
    entry,
    heap: opts.heap || null,
  };
}

/** @param {Buffer} data @param {number} dataBase @param {number} address */
function dataOffset(data, dataBase, address) {
  const off = address - dataBase;
  if (!Number.isInteger(off) || off < 0 || off > data.length) {
    throw new Error(
      `link: absolute address 0x${address.toString(16)} is outside the ` +
      `module data segment [0x${dataBase.toString(16)}, ` +
      `0x${(dataBase + data.length).toString(16)})`);
  }
  return off;
}
