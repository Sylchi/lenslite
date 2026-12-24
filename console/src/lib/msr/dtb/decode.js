/**
 * Flattened device-tree (DTB) reader.
 *
 * Supports the version-16 and version-17 layouts. Every offset, length, token
 * and NUL terminator is bounds-checked; a malformed blob produces a
 * `DtbFormatError` naming the byte offset instead of a partial tree.
 */

import { DtbFormatError } from '../errors.js';
import {
  FDT_BEGIN_NODE,
  FDT_END,
  FDT_END_NODE,
  FDT_MAGIC,
  FDT_NOP,
  FDT_PROP,
} from './encode.js';
import { DeviceTree } from './tree.js';

/** @param {Uint8Array|ArrayBuffer|ArrayBufferView} input @returns {Uint8Array} */
function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError('a DTB must be a Uint8Array, ArrayBuffer or ArrayBufferView');
}

/** @param {number} value @returns {number} */
function align4(value) {
  return (value + 3) & ~3;
}

/** @param {Uint8Array} bytes @returns {string} */
function decodeText(bytes) {
  return new TextDecoder().decode(bytes);
}

/**
 * Decode a flattened device tree.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} input
 * @returns {DeviceTree}
 */
export function decodeDtb(input) {
  const data = toBytes(input);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const length = data.length;

  if (length < 28) {
    throw new DtbFormatError(`buffer of ${length} bytes is too small for a DTB header`, {
      offset: 0,
    });
  }
  const magic = view.getUint32(0, false);
  if (magic !== FDT_MAGIC) {
    throw new DtbFormatError(
      `bad FDT magic 0x${magic.toString(16).padStart(8, '0')} (expected 0x${FDT_MAGIC.toString(16)})`,
      { offset: 0 },
    );
  }

  const totalsize = view.getUint32(4, false);
  const offDtStruct = view.getUint32(8, false);
  const offDtStrings = view.getUint32(12, false);
  const offMemRsvmap = view.getUint32(16, false);
  const version = view.getUint32(20, false);
  const lastCompVersion = view.getUint32(24, false);
  const bootCpuidPhys = length >= 32 ? view.getUint32(28, false) : 0;

  if (version < 16 || lastCompVersion < 16 || lastCompVersion > 17) {
    throw new DtbFormatError(
      `unsupported DTB version ${version} (last compatible ${lastCompVersion}); ` +
      'this reader supports versions 16 and 17',
      { offset: 20 },
    );
  }
  const headerSize = version >= 17 ? 40 : 36;
  if (totalsize < headerSize) {
    throw new DtbFormatError(
      `totalsize ${totalsize} is smaller than the ${headerSize}-byte header`,
      { offset: 4 },
    );
  }
  if (totalsize > length) {
    throw new DtbFormatError(
      `totalsize ${totalsize} exceeds the ${length}-byte buffer`,
      { offset: 4 },
    );
  }
  if (version >= 17 && totalsize < 40) {
    throw new DtbFormatError('version 17 header is truncated', { offset: 36 });
  }
  if (version < 17 && totalsize < 36) {
    throw new DtbFormatError('version 16 header is truncated', { offset: 32 });
  }

  const sizeDtStrings = view.getUint32(32, false);
  let sizeDtStruct;
  if (version >= 17) {
    sizeDtStruct = view.getUint32(36, false);
  } else {
    // Version 16 has no size_dt_struct. In the normal layout the strings block
    // follows the structure block, so it marks the structure end. If a writer
    // placed strings first, the remaining blob is the only available bound.
    sizeDtStruct = offDtStrings > offDtStruct
      ? offDtStrings - offDtStruct
      : totalsize - offDtStruct;
  }

  if ((offDtStruct & 3) !== 0) {
    throw new DtbFormatError('off_dt_struct is not 4-byte aligned', { offset: 8 });
  }
  if ((offMemRsvmap & 7) !== 0) {
    throw new DtbFormatError('off_mem_rsvmap is not 8-byte aligned', { offset: 16 });
  }
  if (offDtStruct > totalsize || offDtStruct + sizeDtStruct > totalsize) {
    throw new DtbFormatError('structure block lies outside the blob', { offset: 8 });
  }
  if (offDtStrings > totalsize || offDtStrings + sizeDtStrings > totalsize) {
    throw new DtbFormatError('strings block lies outside the blob', { offset: 12 });
  }
  if (offMemRsvmap > totalsize || offMemRsvmap + 16 > totalsize) {
    throw new DtbFormatError('memory reserve map lies outside the blob', { offset: 16 });
  }
  if (offDtStruct < headerSize) {
    throw new DtbFormatError('off_dt_struct points inside the header', { offset: 8 });
  }
  if (offDtStrings < headerSize) {
    throw new DtbFormatError('off_dt_strings points inside the header', { offset: 12 });
  }
  if (offMemRsvmap < headerSize) {
    throw new DtbFormatError('off_mem_rsvmap points inside the header', { offset: 16 });
  }
  // The structure and strings blocks are distinct regions of the blob.
  if (offDtStruct < offDtStrings + sizeDtStrings &&
      offDtStrings < offDtStruct + sizeDtStruct) {
    throw new DtbFormatError('structure and strings blocks overlap', {
      offset: Math.max(offDtStruct, offDtStrings),
    });
  }

  const tree = new DeviceTree();
  tree.version = version;
  tree.lastCompVersion = lastCompVersion;
  tree.bootCpuidPhys = bootCpuidPhys;

  // Memory reserve map: 16-byte (address, size) pairs terminated by zeros. The
  // scan stops at the next block so a missing terminator cannot consume the
  // structure or strings block.
  let reserve = offMemRsvmap;
  let reserveLimit = totalsize;
  if (offDtStruct > offMemRsvmap) reserveLimit = Math.min(reserveLimit, offDtStruct);
  if (offDtStrings > offMemRsvmap) reserveLimit = Math.min(reserveLimit, offDtStrings);
  let terminated = false;
  while (reserve + 16 <= reserveLimit) {
    const address = view.getBigUint64(reserve, false);
    const size = view.getBigUint64(reserve + 8, false);
    if (address === 0n && size === 0n) {
      terminated = true;
      break;
    }
    tree.memReserves.push([address, size]);
    reserve += 16;
  }
  if (!terminated) {
    throw new DtbFormatError('memory reserve map has no zero terminator', {
      offset: offMemRsvmap,
    });
  }

  const stringsStart = offDtStrings;
  const stringsEnd = offDtStrings + sizeDtStrings;
  const structureStart = offDtStruct;
  const structureEnd = offDtStruct + sizeDtStruct;

  /**
   * @param {number} offset
   * @param {number} end
   * @param {string} what
   * @returns {{text: string, end: number}}
   */
  const readCString = (offset, end, what) => {
    let nul = offset;
    while (nul < end && data[nul] !== 0) nul++;
    if (nul >= end) {
      throw new DtbFormatError(`unterminated ${what}`, { offset });
    }
    return { text: decodeText(data.subarray(offset, nul)), end: nul };
  };

  /** @type {import('./tree.js').DeviceTreeNode[]} */
  const stack = [];
  let position = structureStart;
  let rootSeen = false;
  let sawEnd = false;

  while (position < structureEnd) {
    if (position + 4 > structureEnd) {
      throw new DtbFormatError('truncated structure token', { offset: position });
    }
    const token = view.getUint32(position, false);
    position += 4;

    if (token === FDT_BEGIN_NODE) {
      const nameStart = position;
      const nameInfo = readCString(nameStart, structureEnd, 'node name');
      const name = nameInfo.text;
      position = align4(nameInfo.end + 1);
      if (position > structureEnd) {
        throw new DtbFormatError('node name padding exceeds the structure block', {
          offset: nameStart,
        });
      }

      let node;
      if (stack.length === 0) {
        if (rootSeen) {
          throw new DtbFormatError('multiple root nodes in the structure block', {
            offset: nameStart,
          });
        }
        rootSeen = true;
        tree.root.name = name;
        node = tree.root;
      } else {
        if (name.length === 0) {
          throw new DtbFormatError('non-root node has an empty name', { offset: nameStart });
        }
        try {
          node = stack[stack.length - 1].addChild(name);
        } catch (error) {
          throw new DtbFormatError(error.message, { offset: nameStart });
        }
      }
      stack.push(node);
      continue;
    }

    if (token === FDT_END_NODE) {
      if (stack.length === 0) {
        throw new DtbFormatError('FDT_END_NODE without a matching FDT_BEGIN_NODE', {
          offset: position - 4,
        });
      }
      stack.pop();
      continue;
    }

    if (token === FDT_PROP) {
      if (stack.length === 0) {
        throw new DtbFormatError('FDT_PROP outside a node', { offset: position - 4 });
      }
      if (position + 8 > structureEnd) {
        throw new DtbFormatError('truncated FDT_PROP header', { offset: position - 4 });
      }
      const valueLength = view.getUint32(position, false);
      const nameOffset = view.getUint32(position + 4, false);
      position += 8;

      if (nameOffset >= sizeDtStrings) {
        throw new DtbFormatError(
          `property name offset ${nameOffset} is outside the strings block`,
          { offset: position - 4 },
        );
      }
      const name = readCString(stringsStart + nameOffset, stringsEnd, 'property name').text;
      if (name.length === 0) {
        throw new DtbFormatError('property has an empty name', {
          offset: stringsStart + nameOffset,
        });
      }
      if (position + valueLength > structureEnd) {
        throw new DtbFormatError('property value exceeds the structure block', {
          offset: position,
        });
      }
      const value = data.slice(position, position + valueLength);
      position = align4(position + valueLength);
      if (position > structureEnd) {
        throw new DtbFormatError('property value padding exceeds the structure block', {
          offset: position,
        });
      }

      try {
        stack[stack.length - 1].addProperty(name, value);
      } catch (error) {
        throw new DtbFormatError(error.message, { offset: position });
      }
      continue;
    }

    if (token === FDT_NOP) continue;

    if (token === FDT_END) {
      if (stack.length !== 0) {
        throw new DtbFormatError('FDT_END while a node is still open', {
          offset: position - 4,
        });
      }
      sawEnd = true;
      break;
    }

    throw new DtbFormatError(`unknown structure token 0x${token.toString(16)}`, {
      offset: position - 4,
    });
  }

  if (!sawEnd) {
    throw new DtbFormatError('structure block has no FDT_END token', {
      offset: structureEnd,
    });
  }
  if (!rootSeen) {
    throw new DtbFormatError('structure block has no root node', { offset: structureStart });
  }

  // Only zero padding or FDT_NOP may follow FDT_END inside the declared size.
  while (position < structureEnd) {
    if (position + 4 > structureEnd) {
      throw new DtbFormatError('non-zero trailing structure padding', { offset: position });
    }
    const token = view.getUint32(position, false);
    if (token !== 0 && token !== FDT_NOP) {
      throw new DtbFormatError(`trailing structure token 0x${token.toString(16)}`, {
        offset: position,
      });
    }
    position += 4;
  }

  // Recover labels from `__symbols__` (dtc -@). The property name is the label
  // and the value is a NUL-terminated absolute path.
  const symbols = tree.root.getChild('__symbols__');
  if (symbols) {
    for (const property of symbols.propertyList) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(property.name)) {
        throw new DtbFormatError(
          `__symbols__ contains an invalid label "${property.name}"`,
          { offset: offDtStruct },
        );
      }
      const path = decodeText(property.value).replace(/\0+$/, '');
      if (path.length === 0) continue;
      let target;
      try {
        target = tree.getNodeByPath(path);
      } catch (error) {
        throw new DtbFormatError(
          `__symbols__ label "${property.name}" points at missing node "${path}"`,
          { offset: offDtStruct },
        );
      }
      if (!target.labels.includes(property.name)) target.labels.push(property.name);
    }
    try {
      tree.rebuildLabels();
    } catch (error) {
      throw new DtbFormatError(error.message, { offset: offDtStruct });
    }
  }

  tree.finalized = true;
  return tree;
}
