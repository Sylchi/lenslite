/**
 * In-memory static linker.
 *
 * This is the only stage that assigns virtual addresses. It takes one or more
 * relocatable modules (see `module.js`), lays out their text/data/bss regions,
 * resolves global symbols, applies relocations and returns the final segment
 * images. The caller writes them with the shared ELF writer; no object file is
 * ever created on disk.
 *
 * The linker is deliberately strict: duplicate strong definitions, undefined
 * symbols, unsupported relocation types and out-of-range patches are errors
 * with enough context to find the module and symbol.
 */

const PAGE = 0x1000;
const DEFAULT_TEXT_BASE = 0x401000;
const DEFAULT_BASE = 0x400000;
const DEFAULT_TEXT_OFFSET = 0x1000;

const align = (n, a) => (n + a - 1) & ~(a - 1);

/**
 * @typedef {import('./module.js').RelocModule} RelocModule
 * @typedef {import('./module.js').ModuleSymbol} ModuleSymbol
 * @typedef {import('./module.js').ModuleRelocation} ModuleRelocation
 */

/**
 * Link modules into final text/data bytes.
 *
 * @param {RelocModule[]} modules
 * @param {{
 *   machine: number,
 *   base?: number,
 *   textOffset?: number,
 *   textBase?: number,
 *   entryName?: string,
 * }} opts
 * @returns {{
 *   text: Buffer,
 *   data: Buffer,
 *   bssSize: number,
 *   entry: number,
 *   entryOffset: number,
 *   textVaddr: number,
 *   dataVaddr: number,
 *   textSize: number,
 *   dataSize: number,
 *   bssVaddr: number,
 *   heap: {metaOff: number, bytes: number}|null,
 *   symbols: Map<string, number>,
 *   modules: RelocModule[],
 * }}
 */
export function linkModules(modules, opts) {
  if (!Array.isArray(modules) || modules.length === 0) {
    throw new Error('link: no input modules');
  }
  if (!Number.isInteger(opts?.machine)) {
    throw new Error('link: missing ELF machine');
  }

  const base = opts.base ?? DEFAULT_BASE;
  const textOffset = opts.textOffset ?? DEFAULT_TEXT_OFFSET;
  const textBase = opts.textBase ?? (base + textOffset);
  const arch = archForMachine(opts.machine);

  // --- layout ------------------------------------------------------------
  // Module text is 16-byte aligned (function starts); data is 8-byte aligned
  // (pointers and most ABI aggregates). Each module keeps its own relative
  // offsets, so its symbols and relocations are simply rebased.
  let textCursor = 0;
  let dataCursor = 0;
  let bssCursor = 0;
  for (const module of modules) {
    if (!module || !Buffer.isBuffer(module.text) || !Buffer.isBuffer(module.data)) {
      throw new Error('link: module must carry Buffer text and data');
    }
    if (module.arch && module.arch !== arch) {
      throw new Error(
        `link: module '${module.name}' targets ${module.arch}, expected ${arch}`);
    }
    module._textOff = align(textCursor, 16);
    textCursor = module._textOff + module.text.length;
    module._dataOff = align(dataCursor, 8);
    dataCursor = module._dataOff + module.data.length;
    module._bssOff = align(bssCursor, 8);
    bssCursor = module._bssOff + Math.max(0, module.bssSize | 0);
  }

  const textSize = textCursor;
  const dataSize = dataCursor;
  const bssSize = bssCursor;
  const dataVaddr = base + align(textOffset + textSize, PAGE);
  const bssVaddr = dataVaddr + align(dataSize, 8);

  const text = Buffer.alloc(textSize);
  const data = Buffer.alloc(Math.max(dataSize, 1));
  for (const module of modules) {
    module.text.copy(text, module._textOff);
    module.data.copy(data, module._dataOff);
  }

  // --- symbols -----------------------------------------------------------
  /** @type {Map<string, {address: number, binding: string, module: RelocModule}>} */
  const globals = new Map();
  for (const module of modules) {
    module._locals = new Map();
    for (const symbol of module.symbols || []) {
      if (!symbol || !symbol.name) continue;
      if (symbol.section === 'undef') continue;
      const address = symbolAddress(symbol, module, textBase, dataVaddr, bssVaddr);
      if ((symbol.binding || 'local') === 'local') {
        module._locals.set(symbol.name, address);
        continue;
      }
      const existing = globals.get(symbol.name);
      if (!existing) {
        globals.set(symbol.name, {
          address, binding: symbol.binding || 'global', module,
        });
      } else if (existing.binding === 'weak' && symbol.binding === 'global') {
        globals.set(symbol.name, { address, binding: 'global', module });
      } else if (existing.binding !== 'weak' && symbol.binding !== 'weak') {
        throw new Error(
          `link: duplicate symbol '${symbol.name}' in ` +
          `'${existing.module.name}' and '${module.name}'`);
      }
    }
  }

  const lookup = (module, name) => {
    if (module._locals.has(name)) return module._locals.get(name);
    const global = globals.get(name);
    return global ? global.address : undefined;
  };

  // Every code generator emits `__start`; the link stage only has to find the
  // symbol. An explicit entry overrides the module's declaration.
  const entryName = opts.entryName || modules.find((m) => m.entry)?.entry;
  if (!entryName) throw new Error('link: no entry symbol');
  let entry;
  for (const module of modules) {
    const address = lookup(module, entryName);
    if (address !== undefined) { entry = address; break; }
  }
  if (entry === undefined) {
    throw new Error(`link: entry symbol '${entryName}' is not defined`);
  }

  // --- relocations -------------------------------------------------------
  for (const module of modules) {
    for (const reloc of module.relocations || []) {
      const address = lookup(module, reloc.symbol);
      if (address === undefined) {
        throw new Error(
          `link: undefined symbol '${reloc.symbol}' referenced by ` +
          `module '${module.name}'`);
      }
      const sectionBase = reloc.section === 'text' ? textBase : dataVaddr;
      const sectionOff = reloc.section === 'text' ? module._textOff : module._dataOff;
      const at = sectionOff + reloc.offset;
      const target = address + (reloc.addend || 0);
      const buffer = reloc.section === 'text' ? text : data;
      applyRelocation(arch, reloc.type, buffer, at, target, sectionBase + at,
        module.name, reloc.symbol);
    }
  }

  // --- heap metadata -----------------------------------------------------
  // The code generator reserves two words in its data segment. Rebase their
  // offset and let the ELF writer patch the arena base/end while extending
  // p_memsz. Multiple heaps would alias the same allocator, so reject them.
  let heap = null;
  for (const module of modules) {
    if (!module.heap) continue;
    if (heap) {
      throw new Error(
        `link: more than one module reserves an allocator arena ` +
        `('${heap.module}' and '${module.name}')`);
    }
    heap = {
      metaOff: module._dataOff + module.heap.metaOff,
      bytes: module.heap.bytes,
      module: module.name,
    };
  }

  return {
    text,
    data,
    bssSize,
    entry,
    entryOffset: entry - textBase,
    textVaddr: textBase,
    dataVaddr,
    textSize,
    dataSize,
    bssVaddr,
    heap: heap ? { metaOff: heap.metaOff, bytes: heap.bytes } : null,
    symbols: new Map([...globals].map(([name, info]) => [name, info.address])),
    modules,
  };
}

/** @param {number} machine */
function archForMachine(machine) {
  if (machine === 62) return 'x86_64';
  if (machine === 183) return 'aarch64';
  throw new Error(`link: unsupported ELF machine ${machine}`);
}

/**
 * @param {ModuleSymbol} symbol
 * @param {RelocModule} module
 * @param {number} textBase
 * @param {number} dataVaddr
 * @param {number} bssVaddr
 */
function symbolAddress(symbol, module, textBase, dataVaddr, bssVaddr) {
  if (symbol.section === 'abs') return symbol.offset;
  if (symbol.section === 'text') return textBase + module._textOff + symbol.offset;
  if (symbol.section === 'data') return dataVaddr + module._dataOff + symbol.offset;
  if (symbol.section === 'bss') return bssVaddr + module._bssOff + symbol.offset;
  throw new Error(
    `link: symbol '${symbol.name}' in '${module.name}' has unknown section ` +
    `'${symbol.section}'`);
}

/**
 * @param {'x86_64'|'aarch64'} arch
 * @param {string} type
 * @param {Buffer} buf
 * @param {number} at offset in buf
 * @param {number} target S + A
 * @param {number} place P
 * @param {string} moduleName
 * @param {string} symbolName
 */
function applyRelocation(arch, type, buf, at, target, place, moduleName, symbolName) {
  if (at < 0 || at >= buf.length) {
    throw new Error(
      `link: ${type} relocation for '${symbolName}' in '${moduleName}' is ` +
      `outside its section`);
  }
  if (arch === 'x86_64') {
    applyX86Relocation(type, buf, at, target, place, moduleName, symbolName);
    return;
  }
  applyA64Relocation(type, buf, at, target, place, moduleName, symbolName);
}

function applyX86Relocation(type, buf, at, target, place, moduleName, symbolName) {
  const fail = (msg) => {
    throw new Error(
      `link: ${msg} (${type} for '${symbolName}' in '${moduleName}')`);
  };
  if (type === 'pc32') {
    const value = target - place;
    if (value < -0x80000000 || value > 0x7fffffff) fail('PC-relative displacement overflow');
    buf.writeInt32LE(value, at);
    return;
  }
  if (type === 'abs32') {
    if (target < 0 || target > 0xffffffff) fail('absolute address does not fit in 32 bits');
    buf.writeUInt32LE(target, at);
    return;
  }
  if (type === 'abs64') {
    if (at + 8 > buf.length) fail('relocation field is truncated');
    buf.writeBigUInt64LE(BigInt.asUintN(64, BigInt(target)), at);
    return;
  }
  if (type === 'pc64') {
    if (at + 8 > buf.length) fail('relocation field is truncated');
    buf.writeBigInt64LE(BigInt(target - place), at);
    return;
  }
  fail(`unsupported x86-64 relocation`);
}

function applyA64Relocation(type, buf, at, target, place, moduleName, symbolName) {
  const fail = (msg) => {
    throw new Error(
      `link: ${msg} (${type} for '${symbolName}' in '${moduleName}')`);
  };
  if (type === 'abs64') {
    if (at + 8 > buf.length) fail('relocation field is truncated');
    buf.writeBigUInt64LE(BigInt.asUintN(64, BigInt(target)), at);
    return;
  }
  if (type === 'abs32') {
    if (target < 0 || target > 0xffffffff) fail('absolute address does not fit in 32 bits');
    buf.writeUInt32LE(target, at);
    return;
  }
  if (at + 4 > buf.length) fail('relocation field is truncated');
  let word = buf.readUInt32LE(at);
  if (type === 'call26' || type === 'jump26') {
    const delta = target - place;
    if ((delta & 3) !== 0) fail('branch target is not 4-byte aligned');
    if (delta < -(1 << 27) || delta >= 1 << 27) fail('branch target out of range');
    word = (word & ~0x3ffffff) | ((delta >> 2) & 0x3ffffff);
  } else if (type === 'condbr19') {
    // B.cond, CBZ and CBNZ share the imm19 field at bits 5..23.
    const delta = target - place;
    if ((delta & 3) !== 0) fail('branch target is not 4-byte aligned');
    if (delta < -(1 << 20) || delta >= 1 << 20) fail('conditional branch target out of range');
    word = (word & ~(0x7ffff << 5)) | (((delta >> 2) & 0x7ffff) << 5);
  } else if (type === 'tstbr14') {
    const delta = target - place;
    if ((delta & 3) !== 0) fail('branch target is not 4-byte aligned');
    if (delta < -(1 << 15) || delta >= 1 << 15) fail('test branch target out of range');
    word = (word & ~(0x3fff << 5)) | (((delta >> 2) & 0x3fff) << 5);
  } else if (type === 'adrp_page') {
    const pages = (((target & ~0xfff) - (place & ~0xfff)) >> 12);
    if (pages < -(1 << 20) || pages >= 1 << 20) fail('ADRP page target out of range');
    const immlo = pages & 3;
    const immhi = (pages >> 2) & 0x7ffff;
    word = (word & ~((0x7ffff << 5) | (3 << 29))) | (immlo << 29) | (immhi << 5);
  } else if (type === 'add_lo12') {
    word = (word & ~(0xfff << 10)) | ((target & 0xfff) << 10);
  } else if (type === 'ldst8_lo12' || type === 'ldst16_lo12' ||
             type === 'ldst32_lo12' || type === 'ldst64_lo12' ||
             type === 'ldst128_lo12') {
    const scale = type === 'ldst8_lo12' ? 0 : type === 'ldst16_lo12' ? 1
      : type === 'ldst32_lo12' ? 2 : type === 'ldst64_lo12' ? 3 : 4;
    const imm = (target & 0xfff) >> scale;
    word = (word & ~(0xfff << 10)) | (imm << 10);
  } else if (type === 'prel32') {
    const delta = target - place;
    if (delta < -0x80000000 || delta > 0x7fffffff) fail('PC-relative displacement overflow');
    buf.writeInt32LE(delta, at);
    return;
  } else {
    fail('unsupported AArch64 relocation');
  }
  buf.writeUInt32LE(word >>> 0, at);
}
