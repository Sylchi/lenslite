/**
 * Flattened device-tree (DTB) writer.
 *
 * Implements the Devicetree Specification v0.4 chapter 5, version 17:
 * a 40-byte big-endian header, an 8-byte-aligned memory-reserve map, the
 * structure block (`FDT_BEGIN_NODE`, `FDT_PROP`, `FDT_END_NODE`, `FDT_END`) and
 * a deduplicated strings block.
 */

import { DtbError, DtbUnsupportedError } from '../errors.js';
import { concatBytes } from '../stdlib/bytes.js';
import { finalizeDeviceTree } from './finalize.js';

const FDT_MAGIC = 0xd00dfeed;
const FDT_BEGIN_NODE = 1;
const FDT_END_NODE = 2;
const FDT_PROP = 3;
const FDT_NOP = 4;
const FDT_END = 9;
const HEADER_SIZE = 40;
const VERSION = 17;
const LAST_COMP_VERSION = 16;

const encoder = new TextEncoder();

/** @param {number} value @returns {Uint8Array} */
function uint32(value) {
  return new Uint8Array([
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]);
}

/** @param {bigint} value @returns {Uint8Array} */
function uint64(value) {
  const bytes = new Uint8Array(8);
  const unsigned = BigInt.asUintN(64, value);
  for (let i = 0; i < 8; i++) {
    bytes[i] = Number((unsigned >> BigInt(8 * (7 - i))) & 0xffn);
  }
  return bytes;
}

/** @param {number} value @returns {number} */
function align4(value) {
  return (value + 3) & ~3;
}

/** @param {number} value @returns {number} */
function align8(value) {
  return (value + 7) & ~7;
}

/** @param {string} text @returns {Uint8Array} */
function cStringBytes(text) {
  if (text.includes('\0')) {
    throw new DtbError(`device-tree name contains a NUL byte: ${JSON.stringify(text)}`);
  }
  const raw = encoder.encode(text);
  const out = new Uint8Array(raw.length + 1);
  out.set(raw);
  out[raw.length] = 0;
  return out;
}

/** Builds the structure and strings blocks together. */
class StructureBuilder {
  constructor() {
    /** @type {Uint8Array[]} */
    this.chunks = [];
    this.size = 0;
    /** @type {Map<string, number>} */
    this.stringOffsets = new Map();
    /** @type {Uint8Array[]} */
    this.stringChunks = [];
    this.stringsSize = 0;
  }

  /** @param {Uint8Array} bytes */
  push(bytes) {
    this.chunks.push(bytes);
    this.size += bytes.length;
  }

  /** @param {number} value */
  word(value) {
    this.push(uint32(value));
  }

  /** Pad the structure block to a four-byte boundary. */
  pad() {
    const extra = align4(this.size) - this.size;
    if (extra > 0) this.push(new Uint8Array(extra));
  }

  /** @param {string} name @returns {number} */
  stringOffset(name) {
    const existing = this.stringOffsets.get(name);
    if (existing !== undefined) return existing;
    const offset = this.stringsSize;
    const bytes = cStringBytes(name);
    this.stringChunks.push(bytes);
    this.stringsSize += bytes.length;
    this.stringOffsets.set(name, offset);
    return offset;
  }

  /** @param {import('./tree.js').DeviceTreeNode} node */
  beginNode(node) {
    this.word(FDT_BEGIN_NODE);
    this.push(cStringBytes(node.name));
    this.pad();
  }

  /** @param {import('./tree.js').DeviceTreeProperty} property */
  property(property) {
    this.word(FDT_PROP);
    this.word(property.value.length);
    this.word(this.stringOffset(property.name));
    if (property.value.length) this.push(property.value);
    this.pad();
  }

  endNode() {
    this.word(FDT_END_NODE);
  }

  end() {
    this.word(FDT_END);
  }

  get structure() {
    return concatBytes(...this.chunks);
  }

  get strings() {
    return concatBytes(...this.stringChunks);
  }
}

/** @param {Uint8Array} bytes @returns {number} */
function readUint32(bytes) {
  return ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
}

/**
 * Replace or create the `__symbols__` node used by `dtc -@`.
 *
 * Like dtc, `-@` also guarantees that every labelled node has a phandle, so a
 * later overlay can refer to it even when the base tree never mentions it.
 *
 * @param {import('./tree.js').DeviceTree} tree
 */
function installSymbols(tree) {
  tree.root.removeChild('__symbols__');

  /** @type {Set<number>} */
  const used = new Set();
  /** @type {import('./tree.js').DeviceTreeNode[]} */
  const labelled = [];
  tree.walk((node) => {
    let explicit = null;
    for (const name of ['phandle', 'linux,phandle']) {
      const property = node.getProperty(name);
      if (!property) continue;
      if (property.value.length !== 4) {
        throw new DtbError(`"${name}" in "${node.path}" must be exactly 4 bytes`);
      }
      const phandle = readUint32(property.value);
      if (phandle === 0 || phandle === 0xffffffff) {
        throw new DtbError(
          `"${name}" in "${node.path}" uses reserved phandle value 0x${phandle.toString(16)}`,
        );
      }
      if (explicit !== null && explicit !== phandle) {
        throw new DtbError(`"${node.path}" has conflicting phandle and linux,phandle values`);
      }
      explicit = phandle;
    }
    if (explicit !== null) {
      if (used.has(explicit)) {
        throw new DtbError(`duplicate phandle 0x${explicit.toString(16)} in "${node.path}"`);
      }
      used.add(explicit);
      node.phandle = explicit;
    }
    if (node !== tree.root && node.labels.length) labelled.push(node);
  });

  let nextPhandle = 1;
  for (const node of labelled) {
    if (node.phandle !== null) continue;
    while (used.has(nextPhandle)) nextPhandle++;
    if (nextPhandle >= 0xffffffff) throw new DtbError('ran out of phandle values');
    const phandle = nextPhandle++;
    used.add(phandle);
    node.phandle = phandle;
    node.addProperty('phandle', uint32(phandle));
  }

  const entries = [];
  for (const node of labelled) {
    for (const label of node.labels) entries.push([label, node.path]);
  }
  if (entries.length === 0) return;
  const symbols = tree.root.addChild('__symbols__');
  for (const [label, path] of entries) {
    symbols.addProperty(label, cStringBytes(path));
  }
}

/**
 * Encode a device tree as a version-17 flattened blob.
 *
 * @param {import('./tree.js').DeviceTree} tree
 * @param {{version?: number, symbols?: boolean, bootCpuidPhys?: number}} [opts]
 * @returns {Uint8Array}
 */
export function encodeDtb(tree, opts = {}) {
  const version = opts.version ?? VERSION;
  if (version !== VERSION) {
    throw new DtbUnsupportedError(
      `only DTB version ${VERSION} can be written (requested ${version})`,
    );
  }
  finalizeDeviceTree(tree);
  if (opts.symbols) installSymbols(tree);

  const bootCpuidPhys = opts.bootCpuidPhys ?? tree.bootCpuidPhys ?? 0;
  if (!Number.isInteger(bootCpuidPhys) || bootCpuidPhys < 0 || bootCpuidPhys > 0xffffffff) {
    throw new DtbError(`boot_cpuid_phys must be a 32-bit unsigned integer (got ${bootCpuidPhys})`);
  }

  const builder = new StructureBuilder();
  const writeNode = (node) => {
    builder.beginNode(node);
    for (const property of node.propertyList) builder.property(property);
    for (const child of node.childList) writeNode(child);
    builder.endNode();
  };
  writeNode(tree.root);
  builder.end();

  const structure = builder.structure;
  const strings = builder.strings;

  const reserveCount = tree.memReserves.length + 1;
  const reserveBytes = reserveCount * 16;
  const offMemRsvmap = HEADER_SIZE;
  const offDtStruct = align8(HEADER_SIZE + reserveBytes);
  const offDtStrings = offDtStruct + structure.length;
  const totalsize = offDtStrings + strings.length;

  const out = new Uint8Array(totalsize);
  const view = new DataView(out.buffer);
  view.setUint32(0, FDT_MAGIC, false);
  view.setUint32(4, totalsize, false);
  view.setUint32(8, offDtStruct, false);
  view.setUint32(12, offDtStrings, false);
  view.setUint32(16, offMemRsvmap, false);
  view.setUint32(20, version, false);
  view.setUint32(24, LAST_COMP_VERSION, false);
  view.setUint32(28, bootCpuidPhys, false);
  view.setUint32(32, strings.length, false);
  view.setUint32(36, structure.length, false);

  let offset = offMemRsvmap;
  for (const [address, size] of tree.memReserves) {
    out.set(uint64(BigInt(address)), offset);
    out.set(uint64(BigInt(size)), offset + 8);
    offset += 16;
  }
  // The terminating zero entry is already present because `out` is zeroed.

  out.set(structure, offDtStruct);
  out.set(strings, offDtStrings);
  return out;
}

export {
  FDT_MAGIC,
  FDT_BEGIN_NODE,
  FDT_END_NODE,
  FDT_PROP,
  FDT_NOP,
  FDT_END,
  HEADER_SIZE,
  VERSION,
  LAST_COMP_VERSION,
};
