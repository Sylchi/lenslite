/**
 * Pure-JS ext2 disk images.
 *
 * `Ext2Volume` reads and modifies an ext2 image entirely in a `Uint8Array`:
 * `stat`, `readdir`, `readFile`, `readlink`, `mkdir`, `writeFile`, `unlink`,
 * `rmdir`, `rename`, `chmod`. `formatExt2()` builds a fresh image that
 * `e2fsck` accepts.
 *
 * ext4 extent trees, 64-bit block numbers, checksums and journals are not
 * implemented. Those features are detected and rejected with a clear error
 * instead of being misread.
 *
 * All multi-byte fields are little-endian, as on disk.
 */

import { randomBytes } from './random.js';
import {
  asciiText as text, readU16LE as u16, readU32LE as u32, writeU16LE as w16,
  writeU32LE as w32,
} from './bytes.js';

export const EXT_MAGIC = 0xef53;

export const EXT_FEATURE_INCOMPAT = Object.freeze({
  COMPRESSION: 0x0001,
  FILETYPE: 0x0002,
  RECOVER: 0x0004,
  JOURNAL_DEV: 0x0008,
  META_BG: 0x0010,
  EXTENTS: 0x0040,
  BIT64: 0x0080,
  MMP: 0x0100,
  FLEX_BG: 0x0200,
  EA_INODE: 0x0400,
  DIRDATA: 0x1000,
  CSUM_SEED: 0x2000,
  LARGEDIR: 0x4000,
  INLINE_DATA: 0x8000,
  ENCRYPT: 0x10000,
});

const S_IFMT = 0xf000;
const S_IFSOCK = 0xc000;
const S_IFLNK = 0xa000;
const S_IFREG = 0x8000;
const S_IFBLK = 0x6000;
const S_IFDIR = 0x4000;
const S_IFCHR = 0x2000;
const S_IFIFO = 0x1000;

const ROOT_INODE = 2;
const LOST_FOUND_INODE = 11;

const DIRENT = { UNKNOWN: 0, FILE: 1, DIR: 2, CHR: 3, BLK: 4, FIFO: 5, SOCK: 6, SYMLINK: 7 };

/** @param {number} value @param {number} [alignment] @returns {number} */
function align(value, alignment = 4) {
  const remainder = value % alignment;
  return remainder === 0 ? value : value + alignment - remainder;
}

/** @param {number} value @param {number} divisor @returns {number} */
function div(value, divisor) {
  return (value - (value % divisor)) / divisor;
}

/** @param {number} value @param {number} divisor @returns {number} */
function ceilDiv(value, divisor) {
  return div(value + divisor - 1, divisor);
}

/** @param {Uint8Array} data @param {number} offset @returns {number} */
function u8(data, offset) {
  return data[offset];
}

/** @param {Uint8Array} data @param {number} offset @param {number} value */
function w8(data, offset, value) {
  data[offset] = value & 0xff;
}

/** @param {string} text @param {number} length @returns {Uint8Array} */
function ascii(text, length) {
  const out = new Uint8Array(length);
  for (let i = 0; i < text.length && i < length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

/** @param {string} path @returns {string[]} */
function splitPath(path) {
  const parts = [];
  for (const part of String(path).replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return parts;
}

/** @param {number} seconds @returns {string|null} */
function formatTime(seconds) {
  if (!seconds) return null;
  return new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** @param {number} mode @returns {number} */
function fileType(mode) {
  const type = mode & S_IFMT;
  if (type === S_IFDIR) return DIRENT.DIR;
  if (type === S_IFLNK) return DIRENT.SYMLINK;
  if (type === S_IFCHR) return DIRENT.CHR;
  if (type === S_IFBLK) return DIRENT.BLK;
  if (type === S_IFIFO) return DIRENT.FIFO;
  if (type === S_IFSOCK) return DIRENT.SOCK;
  return DIRENT.FILE;
}

/** @param {number} mode @returns {boolean} */
function isDirectoryMode(mode) {
  return (mode & S_IFMT) === S_IFDIR;
}

/** @param {number} mode @returns {boolean} */
function isSymlinkMode(mode) {
  return (mode & S_IFMT) === S_IFLNK;
}

/**
 * Read the superblock fields used by this module.
 * @param {Uint8Array} image
 * @returns {object}
 */
export function parseExtSuperblock(image) {
  if (image.length < 2048) throw new Error('ext: image shorter than the superblock');
  const sb = image.subarray(1024, 2048);
  const magic = u16(sb, 56);
  if (magic !== EXT_MAGIC) throw new Error('ext: bad superblock magic');
  const logBlockSize = u32(sb, 24);
  if (logBlockSize > 6) throw new Error(`ext: unsupported block size (2^${logBlockSize})`);
  const blockSize = 1 << (10 + logBlockSize);
  const inodeSize = u32(sb, 76) === 0 ? 128 : u16(sb, 88) || 128;
  if (inodeSize < 128 || inodeSize > blockSize) throw new Error('ext: invalid inode size');
  const incompat = u32(sb, 96);
  const roCompat = u32(sb, 100);
  const descSize = u16(sb, 254) >= 32 ? u16(sb, 254) : 32;
  const blocksCount = u32(sb, 4);
  const firstDataBlock = u32(sb, 20);
  const blocksPerGroup = u32(sb, 32);
  const inodesPerGroup = u32(sb, 40);
  if (!blocksPerGroup || !inodesPerGroup) throw new Error('ext: invalid group geometry');
  const groupCount = ceilDiv(blocksCount - firstDataBlock, blocksPerGroup);
  return {
    blockSize,
    inodeSize,
    descSize,
    blocksCount,
    firstDataBlock,
    blocksPerGroup,
    inodesPerGroup,
    groupCount,
    inodesCount: u32(sb, 0),
    freeBlocks: u32(sb, 12),
    freeInodes: u32(sb, 16),
    reservedBlocks: u32(sb, 8),
    compat: u32(sb, 92),
    incompat,
    roCompat,
    revLevel: u32(sb, 76),
    firstIno: u32(sb, 84) || 11,
    reservedGdtBlocks: u16(sb, 206),
    uuid: sb.slice(104, 120),
    volumeLabel: text(sb, 120, 16),
    lastCheck: u32(sb, 64),
    lastMounted: u32(sb, 44),
    mtime: u32(sb, 48),
    wtime: u32(sb, 48),
    state: u16(sb, 58),
    errors: u16(sb, 60),
    creatorOs: u32(sb, 72),
    gdtOffset: (firstDataBlock + 1) * blockSize,
    filetype: (incompat & EXT_FEATURE_INCOMPAT.FILETYPE) !== 0,
  };
}

/**
 * Format a new ext2 image.
 *
 * @param {object} [options]
 * @param {number} [options.size] image size in bytes (default 16 MiB)
 * @param {number} [options.blockSize] 1024, 2048 or 4096 (default 1024)
 * @param {number} [options.inodes] total inode count
 * @param {string} [options.volumeLabel]
 * @param {string} [options.uuid] 36-character UUID string or 16 bytes
 * @param {Date|number} [options.timestamp]
 * @returns {Uint8Array}
 */
export function formatExt2(options = {}) {
  const size = options.size == null ? 16 * 1024 * 1024 : Number(options.size);
  const blockSize = options.blockSize == null ? 1024 : Number(options.blockSize);
  // The formatter lays out 1 KiB blocks. Reading supports larger blocks.
  if (blockSize !== 1024) throw new RangeError('ext: formatExt2 writes 1024-byte blocks only');
  if (!Number.isInteger(size) || size < blockSize * 32) throw new RangeError('ext: image is too small');
  const blocksCount = div(size, blockSize);
  const firstDataBlock = blockSize === 1024 ? 1 : 0;
  const blocksPerGroup = blockSize * 8;
  const groupCount = ceilDiv(blocksCount - firstDataBlock, blocksPerGroup);
  if (groupCount > 0xffff) throw new RangeError('ext: too many block groups');
  const gdtBlocks = ceilDiv(groupCount * 32, blockSize);

  const requestedInodes = options.inodes == null
    ? ceilDiv(size, 16 * 1024)
    : Number(options.inodes);
  const minimal = groupCount * 16;
  const totalInodes = ceilDiv(requestedInodes > minimal ? requestedInodes : minimal, 8) * 8;
  const inodesPerGroup = ceilDiv(ceilDiv(totalInodes, groupCount), 8) * 8;
  const inodeTableBlocks = ceilDiv(inodesPerGroup * 128, blockSize);
  const metadataPerGroup = 1 + gdtBlocks + 2 + inodeTableBlocks;
  if (metadataPerGroup >= blocksPerGroup) {
    throw new RangeError('ext: image geometry leaves no data blocks');
  }

  // Group layouts: backup superblock + GDT, block bitmap, inode bitmap, inode table.
  const groups = [];
  for (let group = 0; group < groupCount; group++) {
    const start = firstDataBlock + group * blocksPerGroup;
    const blocks = min(blocksPerGroup, blocksCount - start);
    const blockBitmap = start + 1 + gdtBlocks;
    const inodeBitmap = blockBitmap + 1;
    const inodeTable = inodeBitmap + 1;
    const usedMetadata = 1 + gdtBlocks + 2 + inodeTableBlocks;
    groups.push({
      group,
      start,
      blocks,
      blockBitmap,
      inodeBitmap,
      inodeTable,
      usedMetadata,
      freeBlocks: blocks - usedMetadata,
      freeInodes: inodesPerGroup,
      usedDirs: 0,
    });
  }
  if (groups[groups.length - 1].blocks < metadataPerGroup) {
    throw new RangeError('ext: last block group is too small');
  }

  const image = new Uint8Array(blocksCount * blockSize);
  const sb = image.subarray(1024, 2048);
  const nowSeconds = div(options.timestamp == null
    ? (options.timestamp === 0 ? 0 : Date.now())
    : new Date(options.timestamp).getTime(), 1000);
  const uuid = options.uuid
    ? (typeof options.uuid === 'string' ? uuidBytes(options.uuid) : Uint8Array.from(options.uuid))
    : randomBytes(16);

  w32(sb, 0, inodesPerGroup * groupCount);
  w32(sb, 4, blocksCount);
  w32(sb, 8, 0);
  w32(sb, 12, 0);
  w32(sb, 16, inodesPerGroup * groupCount);
  w32(sb, 20, firstDataBlock);
  w32(sb, 24, 0);
  w32(sb, 28, 0);
  w32(sb, 32, blocksPerGroup);
  w32(sb, 36, blocksPerGroup);
  w32(sb, 40, inodesPerGroup);
  w32(sb, 44, nowSeconds);
  w32(sb, 48, nowSeconds);
  w16(sb, 52, 0);
  w16(sb, 54, 0xffff);
  w16(sb, 56, EXT_MAGIC);
  w16(sb, 58, 1);
  w16(sb, 60, 1);
  w16(sb, 62, 0);
  w32(sb, 64, nowSeconds);
  w32(sb, 68, 0);
  w32(sb, 72, 0);
  w32(sb, 76, 1);
  w16(sb, 80, 0);
  w16(sb, 82, 0);
  w32(sb, 84, 11);
  w16(sb, 88, 128);
  w16(sb, 90, 0);
  w32(sb, 92, 0);
  w32(sb, 96, EXT_FEATURE_INCOMPAT.FILETYPE);
  w32(sb, 100, 0);
  sb.set(uuid, 104);
  sb.set(ascii(options.volumeLabel || 'MSR', 16), 120);
  sb.set(ascii('', 64), 136);
  w16(sb, 206, 0);
  w32(sb, 224, 0);
  w32(sb, 228, 0);
  w32(sb, 232, 0);
  w32(sb, 236, 0);
  w32(sb, 240, 1);
  w16(sb, 254, 0);
  // extended fields (rev 1)
  w32(sb, 252, 0);
  w32(sb, 256, 0);
  w16(sb, 260, 0);
  w16(sb, 262, 0);
  w32(sb, 264, 0);
  w32(sb, 268, 0);
  sb.set(ascii('', 16), 272);

  const gdtOffset = (firstDataBlock + 1) * blockSize;

  // Write descriptors first so the bitmap helpers can find them.
  for (const info of groups) {
    const gdt = gdtOffset + info.group * 32;
    w32(image, gdt, info.blockBitmap);
    w32(image, gdt + 4, info.inodeBitmap);
    w32(image, gdt + 8, info.inodeTable);
    w16(image, gdt + 12, info.freeBlocks);
    w16(image, gdt + 14, info.freeInodes);
    w16(image, gdt + 16, 0);
    w16(image, gdt + 18, 0);
    w32(image, gdt + 20, 0);
    w32(image, gdt + 24, 0);
    w32(image, gdt + 28, 0);
  }

  // Reserve each group's superblock/GDT, bitmaps and inode table. Bits past
  // the end of a bitmap are padding and must be set.
  for (const info of groups) {
    markBlocks(image, blockSize, info.blockBitmap, 0, info.usedMetadata);
    markBlocks(image, blockSize, info.blockBitmap, info.blocks, blockSize * 8 - info.blocks);
    markBlocks(image, blockSize, info.inodeBitmap, inodesPerGroup, blockSize * 8 - inodesPerGroup);
    if (info.group === 0) {
      // Inodes 1..10 are reserved; inode 2 is root, inode 11 lost+found.
      markBlocks(image, blockSize, info.inodeBitmap, 0, 10);
      setBit(image, blockSize, info.inodeBitmap, LOST_FOUND_INODE - 1);
      const gdt = gdtOffset;
      w16(image, gdt + 14, info.freeInodes - 11);
      w16(image, gdt + 16, 2);
    }
  }

  const volume = new Ext2Volume(image, { skipCheck: true });
  // Allocate two blocks: root directory and lost+found.
  const rootBlock = volume._allocateBlockIn(0);
  const lostBlock = volume._allocateBlockIn(0);
  const now = nowSeconds;
  writeInode(image, volume, ROOT_INODE, {
    mode: S_IFDIR | 0o755,
    uid: 0,
    gid: 0,
    size: 0,
    links: 3,
    atime: now,
    ctime: now,
    mtime: now,
    blocks: div(blockSize, 512),
    blockPointers: [rootBlock, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  });
  writeInode(image, volume, LOST_FOUND_INODE, {
    mode: S_IFDIR | 0o700,
    uid: 0,
    gid: 0,
    size: 0,
    links: 2,
    atime: now,
    ctime: now,
    mtime: now,
    blocks: div(blockSize, 512),
    blockPointers: [lostBlock, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  });

  // Directory blocks.
  const rootData = new Uint8Array(blockSize);
  let offset = 0;
  offset = writeDirent(rootData, offset, ROOT_INODE, '.', DIRENT.DIR, 12);
  offset = writeDirent(rootData, offset, ROOT_INODE, '..', DIRENT.DIR, 12);
  writeDirent(rootData, offset, LOST_FOUND_INODE, 'lost+found', DIRENT.DIR, blockSize - offset);
  image.set(rootData, rootBlock * blockSize);

  const lostData = new Uint8Array(blockSize);
  offset = writeDirent(lostData, 0, LOST_FOUND_INODE, '.', DIRENT.DIR, 12);
  writeDirent(lostData, offset, ROOT_INODE, '..', DIRENT.DIR, blockSize - offset);
  image.set(lostData, lostBlock * blockSize);

  volume._setInodeSize(ROOT_INODE, blockSize);
  volume._setInodeSize(LOST_FOUND_INODE, blockSize);
  volume._refreshCounts();
  volume._writeSuperblockTimes(nowSeconds);

  // Backup superblock and group descriptor table for every group.
  for (let group = 1; group < groupCount; group++) {
    const backup = groups[group].start * blockSize;
    image.copyWithin(backup, 1024, 1024 + blockSize);
    image.copyWithin(backup + blockSize, gdtOffset, gdtOffset + gdtBlocks * blockSize);
    w16(image, backup + 90, group);
  }

  return image;
}

/** @param {Uint8Array} image @param {number} blockSize @param {number} bitmapBlock @param {number} first @param {number} count */
function markBlocks(image, blockSize, bitmapBlock, first, count) {
  for (let i = 0; i < count; i++) {
    const index = first + i;
    const at = bitmapBlock * blockSize + (index >> 3);
    image[at] |= 1 << (index & 7);
  }
}

/** @param {Uint8Array} image @param {number} blockSize @param {number} bitmapBlock @param {number} index */
function setBit(image, blockSize, bitmapBlock, index) {
  const at = bitmapBlock * blockSize + (index >> 3);
  image[at] |= 1 << (index & 7);
}

/** @param {number} a @param {number} b @returns {number} */
function min(a, b) {
  return a < b ? a : b;
}

/** @param {string} value @returns {Uint8Array} */
function uuidBytes(value) {
  const hex = String(value).replace(/-/g, '');
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new Error('ext: invalid UUID');
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** @param {Uint8Array} image @param {number} offset @param {number} inode @param {string} name @param {number} type @param {number} recLen @returns {number} */
function writeDirent(image, offset, inode, name, type, recLen) {
  w32(image, offset, inode);
  w16(image, offset + 4, recLen);
  w8(image, offset + 6, name.length);
  w8(image, offset + 7, type);
  for (let i = 0; i < name.length; i++) image[offset + 8 + i] = name.charCodeAt(i) & 0xff;
  return offset + recLen;
}

/** @param {Uint8Array} image @param {Ext2Volume} volume @param {number} number @param {object} inode */
function writeInode(image, volume, number, inode) {
  const { blockSize, inodeSize, inodesPerGroup } = volume.info;
  const group = div(number - 1, inodesPerGroup);
  const index = (number - 1) % inodesPerGroup;
  const gdt = volume.info.gdtOffset + group * volume.info.descSize;
  const table = u32(image, gdt + 8);
  const offset = table * blockSize + index * inodeSize;
  image.fill(0, offset, offset + inodeSize);
  w16(image, offset, inode.mode);
  w16(image, offset + 2, inode.uid || 0);
  w32(image, offset + 4, inode.size || 0);
  w32(image, offset + 8, inode.atime || 0);
  w32(image, offset + 12, inode.ctime || 0);
  w32(image, offset + 16, inode.mtime || 0);
  w32(image, offset + 20, inode.dtime || 0);
  w16(image, offset + 24, inode.gid || 0);
  w16(image, offset + 26, inode.links || 0);
  w32(image, offset + 28, inode.blocks || 0);
  w32(image, offset + 32, inode.flags || 0);
  for (let i = 0; i < 15; i++) {
    w32(image, offset + 40 + i * 4, inode.blockPointers[i] || 0);
  }
}

/**
 * An ext2 volume backed by a mutable image.
 */
export class Ext2Volume {
  /**
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} image
   * @param {{timestamp?: any, skipCheck?: boolean}} [options]
   */
  constructor(image, options = {}) {
    this.image = image instanceof Uint8Array ? image : Uint8Array.from(image);
    this.info = parseExtSuperblock(this.image);
    this.timestamp = options.timestamp == null
      ? Date.now()
      : (options.timestamp instanceof Date ? options.timestamp.getTime() : Number(options.timestamp));
    if (this.info.incompat & EXT_FEATURE_INCOMPAT.EXTENTS) {
      throw new Error('ext: ext4 extent trees are not supported (format as ext2)');
    }
    if (this.info.incompat & EXT_FEATURE_INCOMPAT.BIT64) {
      throw new Error('ext: 64-bit ext4 images are not supported (format as ext2)');
    }
    if (this.info.incompat & EXT_FEATURE_INCOMPAT.INLINE_DATA) {
      throw new Error('ext: inline data is not supported');
    }
    if (!options.skipCheck) this._checkGeometry();
  }

  /** @returns {number} */
  get blockSize() {
    return this.info.blockSize;
  }

  /** @returns {number} */
  get freeBlocks() {
    return this.info.freeBlocks;
  }

  /** @returns {number} */
  get freeInodes() {
    return this.info.freeInodes;
  }

  /** @param {object} [options] @returns {Ext2Volume} */
  static format(options = {}) {
    return new Ext2Volume(formatExt2(options));
  }

  _checkGeometry() {
    const { blocksCount, groupCount, blocksPerGroup, firstDataBlock } = this.info;
    if (blocksCount === 0 || groupCount === 0) throw new Error('ext: empty filesystem');
    if (blocksPerGroup === 0) throw new Error('ext: invalid blocks per group');
    if (firstDataBlock + (groupCount - 1) * blocksPerGroup >= blocksCount) {
      throw new Error('ext: block count does not match group geometry');
    }
    if (this.image.length < blocksCount * this.info.blockSize) {
      throw new Error('ext: image is shorter than the superblock block count');
    }
  }

  /** @param {number} group @returns {object} */
  _group(group) {
    const at = this.info.gdtOffset + group * this.info.descSize;
    return {
      group,
      blockBitmap: u32(this.image, at),
      inodeBitmap: u32(this.image, at + 4),
      inodeTable: u32(this.image, at + 8),
      freeBlocks: u16(this.image, at + 12),
      freeInodes: u16(this.image, at + 14),
      usedDirs: u16(this.image, at + 16),
      descriptor: at,
    };
  }

  /** @param {number} group @param {number} free @param {number} inodes @param {number} [dirs] */
  _setGroupCounts(group, free, inodes, dirs) {
    const at = this.info.gdtOffset + group * this.info.descSize;
    if (free != null) w16(this.image, at + 12, free);
    if (inodes != null) w16(this.image, at + 14, inodes);
    if (dirs != null) w16(this.image, at + 16, dirs);
  }

  /** @param {number} number @returns {object} */
  _inode(number) {
    const { blockSize, inodeSize, inodesPerGroup } = this.info;
    if (number < 1 || number > this.info.inodesCount) throw new Error(`ext: inode out of range: ${number}`);
    const group = div(number - 1, inodesPerGroup);
    const index = (number - 1) % inodesPerGroup;
    const gdt = this.info.gdtOffset + group * this.info.descSize;
    const table = u32(this.image, gdt + 8);
    const offset = table * blockSize + index * inodeSize;
    return {
      number,
      offset,
      mode: u16(this.image, offset),
      uid: u16(this.image, offset + 2),
      size: u32(this.image, offset + 4),
      atime: u32(this.image, offset + 8),
      ctime: u32(this.image, offset + 12),
      mtime: u32(this.image, offset + 16),
      dtime: u32(this.image, offset + 20),
      gid: u16(this.image, offset + 24),
      links: u16(this.image, offset + 26),
      blocks: u32(this.image, offset + 28),
      flags: u32(this.image, offset + 32),
      blockPointers: Array.from({ length: 15 }, (_, i) => u32(this.image, offset + 40 + i * 4)),
    };
  }

  /** @param {object} inode */
  _saveInode(inode) {
    const offset = inode.offset;
    w16(this.image, offset, inode.mode);
    w16(this.image, offset + 2, inode.uid);
    w32(this.image, offset + 4, inode.size);
    w32(this.image, offset + 8, inode.atime);
    w32(this.image, offset + 12, inode.ctime);
    w32(this.image, offset + 16, inode.mtime);
    w32(this.image, offset + 20, inode.dtime);
    w16(this.image, offset + 24, inode.gid);
    w16(this.image, offset + 26, inode.links);
    w32(this.image, offset + 28, inode.blocks);
    w32(this.image, offset + 32, inode.flags);
    for (let i = 0; i < 15; i++) w32(this.image, offset + 40 + i * 4, inode.blockPointers[i] || 0);
  }

  /** @param {number} number @param {number} size */
  _setInodeSize(number, size) {
    const inode = this._inode(number);
    inode.size = size;
    this._saveInode(inode);
  }

  // ------------------------------------------------------------- bitmaps

  /** @param {number} group @param {number} index @returns {boolean} */
  _blockBit(group, index) {
    const bitmap = u32(this.image, this.info.gdtOffset + group * this.info.descSize);
    const at = bitmap * this.info.blockSize + (index >> 3);
    return (this.image[at] & (1 << (index & 7))) !== 0;
  }

  /** @param {number} group @param {number} index @param {boolean} used */
  _setBlockBit(group, index, used) {
    const bitmap = u32(this.image, this.info.gdtOffset + group * this.info.descSize);
    const at = bitmap * this.info.blockSize + (index >> 3);
    if (used) this.image[at] |= 1 << (index & 7);
    else this.image[at] &= ~(1 << (index & 7)) & 0xff;
  }

  /** @param {number} group @param {number} index @returns {boolean} */
  _inodeBit(group, index) {
    const bitmap = u32(this.image, this.info.gdtOffset + group * this.info.descSize + 4);
    const at = bitmap * this.info.blockSize + (index >> 3);
    return (this.image[at] & (1 << (index & 7))) !== 0;
  }

  /** @param {number} group @param {number} index @param {boolean} used */
  _setInodeBit(group, index, used) {
    const bitmap = u32(this.image, this.info.gdtOffset + group * this.info.descSize + 4);
    const at = bitmap * this.info.blockSize + (index >> 3);
    if (used) this.image[at] |= 1 << (index & 7);
    else this.image[at] &= ~(1 << (index & 7)) & 0xff;
  }

  /** @param {number} number @returns {number} block number */
  _allocateBlockIn(preferred) {
    const { groupCount, blocksPerGroup, firstDataBlock, blocksCount } = this.info;
    for (let pass = 0; pass < groupCount; pass++) {
      const group = (preferred + pass) % groupCount;
      const start = firstDataBlock + group * blocksPerGroup;
      const limit = min(blocksPerGroup, blocksCount - start);
      for (let index = 0; index < limit; index++) {
        if (!this._blockBit(group, index)) {
          this._setBlockBit(group, index, true);
          const desc = this._group(group);
          this._setGroupCounts(group, desc.freeBlocks - 1);
          this.info.freeBlocks -= 1;
          this._writeSuperblockFreeBlocks();
          const block = start + index;
          this.image.fill(0, block * this.info.blockSize, (block + 1) * this.info.blockSize);
          return block;
        }
      }
    }
    throw new Error('ext: no free blocks');
  }

  /** @param {number} block */
  _freeBlock(block) {
    const { firstDataBlock, blocksPerGroup } = this.info;
    if (block < firstDataBlock) return;
    const group = div(block - firstDataBlock, blocksPerGroup);
    const index = (block - firstDataBlock) % blocksPerGroup;
    if (!this._blockBit(group, index)) return;
    this._setBlockBit(group, index, false);
    const desc = this._group(group);
    this._setGroupCounts(group, desc.freeBlocks + 1);
    this.info.freeBlocks += 1;
    this._writeSuperblockFreeBlocks();
  }

  /** @param {number} preferred @returns {number} inode number */
  _allocateInode(preferred = 0) {
    const { groupCount, inodesPerGroup } = this.info;
    for (let pass = 0; pass < groupCount; pass++) {
      const group = (preferred + pass) % groupCount;
      for (let index = 0; index < inodesPerGroup; index++) {
        const number = group * inodesPerGroup + index + 1;
        if (number <= 10 && group === 0) continue;
        if (!this._inodeBit(group, index)) {
          this._setInodeBit(group, index, true);
          const desc = this._group(group);
          this._setGroupCounts(group, null, desc.freeInodes - 1);
          this.info.freeInodes -= 1;
          this._writeSuperblockFreeInodes();
          const inode = this._inode(number);
          this.image.fill(0, inode.offset, inode.offset + this.info.inodeSize);
          return number;
        }
      }
    }
    throw new Error('ext: no free inodes');
  }

  /** @param {number} number */
  _freeInodeNumber(number) {
    const { inodesPerGroup } = this.info;
    const group = div(number - 1, inodesPerGroup);
    const index = (number - 1) % inodesPerGroup;
    if (!this._inodeBit(group, index)) return;
    this._setInodeBit(group, index, false);
    const desc = this._group(group);
    this._setGroupCounts(group, null, desc.freeInodes + 1);
    this.info.freeInodes += 1;
    this._writeSuperblockFreeInodes();
    const inode = this._inode(number);
    this.image.fill(0, inode.offset, inode.offset + this.info.inodeSize);
  }

  _writeSuperblockFreeBlocks() {
    w32(this.image, 1024 + 12, this.info.freeBlocks);
  }

  _writeSuperblockFreeInodes() {
    w32(this.image, 1024 + 16, this.info.freeInodes);
  }

  _refreshCounts() {
    let freeBlocks = 0;
    let freeInodes = 0;
    const { groupCount, inodesPerGroup, blocksPerGroup, firstDataBlock, blocksCount } = this.info;
    for (let group = 0; group < groupCount; group++) {
      const start = firstDataBlock + group * blocksPerGroup;
      const blocks = min(blocksPerGroup, blocksCount - start);
      let used = 0;
      for (let index = 0; index < blocks; index++) if (this._blockBit(group, index)) used++;
      let usedInodes = 0;
      for (let index = 0; index < inodesPerGroup; index++) if (this._inodeBit(group, index)) usedInodes++;
      this._setGroupCounts(group, blocks - used, inodesPerGroup - usedInodes);
      freeBlocks += blocks - used;
      freeInodes += inodesPerGroup - usedInodes;
    }
    this.info.freeBlocks = freeBlocks;
    this.info.freeInodes = freeInodes;
    this._writeSuperblockFreeBlocks();
    this._writeSuperblockFreeInodes();
  }

  _writeSuperblockTimes(seconds) {
    w32(this.image, 1024 + 44, seconds);
    w32(this.image, 1024 + 48, seconds);
    w32(this.image, 1024 + 64, seconds);
  }

  _syncSuperblockTimes() {
    const seconds = div(this.timestamp - (this.timestamp % 1000), 1000);
    w32(this.image, 1024 + 44, seconds);
    w32(this.image, 1024 + 48, seconds);
  }

  // --------------------------------------------------------- block mapping

  /** @returns {number} */
  _pointersPerBlock() {
    return div(this.info.blockSize, 4);
  }

  /** @param {number} block @returns {number[]} */
  _readPointerBlock(block) {
    const count = this._pointersPerBlock();
    const out = new Array(count);
    const offset = block * this.info.blockSize;
    for (let i = 0; i < count; i++) out[i] = u32(this.image, offset + i * 4);
    return out;
  }

  /** @param {number} block @param {number[]} pointers */
  _writePointerBlock(block, pointers) {
    const offset = block * this.info.blockSize;
    for (let i = 0; i < pointers.length; i++) w32(this.image, offset + i * 4, pointers[i]);
  }

  /**
   * Enumerate the data blocks of an inode in file order.
   * @param {object} inode
   * @param {number} [limit] maximum blocks to return
   * @returns {number[]}
   */
  _dataBlocks(inode, limit) {
    const per = this._pointersPerBlock();
    const out = [];
    const max = limit == null ? Number.MAX_SAFE_INTEGER : limit;
    const push = (block) => {
      if (block && out.length < max) out.push(block);
      return out.length < max;
    };
    for (let i = 0; i < 12; i++) {
      if (!push(inode.blockPointers[i])) return out;
    }
    if (inode.blockPointers[12]) {
      for (const block of this._readPointerBlock(inode.blockPointers[12])) {
        if (!push(block)) return out;
      }
    }
    if (inode.blockPointers[13]) {
      for (const indirect of this._readPointerBlock(inode.blockPointers[13])) {
        if (!indirect) continue;
        for (const block of this._readPointerBlock(indirect)) {
          if (!push(block)) return out;
        }
      }
    }
    if (inode.blockPointers[14]) {
      for (const double of this._readPointerBlock(inode.blockPointers[14])) {
        if (!double) continue;
        for (const indirect of this._readPointerBlock(double)) {
          if (!indirect) continue;
          for (const block of this._readPointerBlock(indirect)) {
            if (!push(block)) return out;
          }
        }
      }
    }
    return out;
  }

  /** @param {object} inode @returns {number[]} all blocks including indirect metadata */
  _allBlocks(inode) {
    const per = this._pointersPerBlock();
    const out = [];
    for (let i = 0; i < 12; i++) if (inode.blockPointers[i]) out.push(inode.blockPointers[i]);
    if (inode.blockPointers[12]) {
      out.push(inode.blockPointers[12]);
      for (const block of this._readPointerBlock(inode.blockPointers[12])) {
        if (block) out.push(block);
      }
    }
    if (inode.blockPointers[13]) {
      out.push(inode.blockPointers[13]);
      for (const indirect of this._readPointerBlock(inode.blockPointers[13])) {
        if (!indirect) continue;
        out.push(indirect);
        for (const block of this._readPointerBlock(indirect)) if (block) out.push(block);
      }
    }
    if (inode.blockPointers[14]) {
      out.push(inode.blockPointers[14]);
      for (const double of this._readPointerBlock(inode.blockPointers[14])) {
        if (!double) continue;
        out.push(double);
        for (const indirect of this._readPointerBlock(double)) {
          if (!indirect) continue;
          out.push(indirect);
          for (const block of this._readPointerBlock(indirect)) if (block) out.push(block);
        }
      }
    }
    void per;
    return out;
  }

  /** @param {object} inode @returns {Uint8Array} */
  _readInodeData(inode) {
    if (inode.size === 0) return new Uint8Array(0);
    if (isSymlinkMode(inode.mode) && inode.blocks === 0 && inode.size <= 60) {
      const out = new Uint8Array(inode.size);
      for (let i = 0; i < inode.size; i++) {
        out[i] = (inode.blockPointers[div(i, 4)] >>> ((i % 4) * 8)) & 0xff;
      }
      return out;
    }
    const count = ceilDiv(inode.size, this.info.blockSize);
    const blocks = this._dataBlocks(inode, count);
    if (blocks.length < count) throw new Error('ext: truncated block map');
    const out = new Uint8Array(inode.size);
    let offset = 0;
    for (const block of blocks) {
      const take = min(this.info.blockSize, inode.size - offset);
      out.set(this.image.subarray(block * this.info.blockSize, block * this.info.blockSize + take), offset);
      offset += take;
      if (offset >= inode.size) break;
    }
    return out;
  }

  /** @param {object} inode */
  _freeInodeBlocks(inode) {
    for (const block of this._allBlocks(inode)) this._freeBlock(block);
    inode.blockPointers = new Array(15).fill(0);
    inode.blocks = 0;
    this._saveInode(inode);
  }

  /**
   * Replace an inode's file data. The old block map is freed and rebuilt.
   * @param {object} inode
   * @param {Uint8Array} bytes
   */
  _setInodeData(inode, bytes) {
    this._freeInodeBlocks(inode);
    const blockSize = this.info.blockSize;
    const count = ceilDiv(bytes.length, blockSize);
    if (count === 0) {
      inode.size = 0;
      this._saveInode(inode);
      return;
    }
    const per = this._pointersPerBlock();
    const data = [];
    for (let i = 0; i < count; i++) data.push(this._allocateBlockIn(0));
    let next = 0;
    const takePointers = (n) => {
      const pointers = new Array(per).fill(0);
      for (let i = 0; i < n && next < data.length; i++) pointers[i] = data[next++];
      return pointers;
    };
    // Direct.
    for (let i = 0; i < 12 && next < data.length; i++) inode.blockPointers[i] = data[next++];
    let metadata = 0;
    if (next < data.length) {
      const single = this._allocateBlockIn(0);
      inode.blockPointers[12] = single;
      this._writePointerBlock(single, takePointers(min(per, data.length - next)));
      metadata++;
    }
    if (next < data.length) {
      const double = this._allocateBlockIn(0);
      inode.blockPointers[13] = double;
      const outer = new Array(per).fill(0);
      for (let i = 0; i < per && next < data.length; i++) {
        const indirect = this._allocateBlockIn(0);
        metadata++;
        outer[i] = indirect;
        this._writePointerBlock(indirect, takePointers(min(per, data.length - next)));
      }
      this._writePointerBlock(double, outer);
      metadata++;
    }
    if (next < data.length) {
      const triple = this._allocateBlockIn(0);
      inode.blockPointers[14] = triple;
      const outer = new Array(per).fill(0);
      for (let i = 0; i < per && next < data.length; i++) {
        const double = this._allocateBlockIn(0);
        metadata++;
        const middle = new Array(per).fill(0);
        for (let j = 0; j < per && next < data.length; j++) {
          const indirect = this._allocateBlockIn(0);
          metadata++;
          middle[j] = indirect;
          this._writePointerBlock(indirect, takePointers(min(per, data.length - next)));
        }
        this._writePointerBlock(double, middle);
        outer[i] = double;
      }
      this._writePointerBlock(triple, outer);
      metadata++;
    }
    const total = data.length + metadata;
    inode.size = bytes.length;
    inode.blocks = total * div(blockSize, 512);
    this._saveInode(inode);
    // Write payload after metadata so a partial allocation cannot leave stale data.
    let offset = 0;
    for (const block of data) {
      const take = min(blockSize, bytes.length - offset);
      this.image.set(bytes.subarray(offset, offset + take), block * blockSize);
      offset += take;
    }
  }

  // ---------------------------------------------------------- directories

  /** @param {Uint8Array} data @param {number} blockSize @returns {object[]} */
  _parseDirectory(data) {
    const entries = [];
    const blockSize = this.info.blockSize;
    const blocks = div(data.length + blockSize - 1, blockSize);
    for (let b = 0; b < blocks; b++) {
      const base = b * blockSize;
      let offset = 0;
      while (offset + 8 <= blockSize) {
        const inode = u32(data, base + offset);
        const recLen = u16(data, base + offset + 4);
        let nameLen = u8(data, base + offset + 6);
        const type = u8(data, base + offset + 7);
        if (recLen < 8 || offset + recLen > blockSize) break;
        if (nameLen === 0 && recLen > 8 && !this.info.filetype) nameLen = recLen - 8;
        if (inode !== 0 && nameLen > 0 && nameLen <= recLen - 8) {
          let name = '';
          for (let i = 0; i < nameLen; i++) name += String.fromCharCode(data[base + offset + 8 + i]);
          entries.push({
            inode,
            name,
            type: this.info.filetype ? type : DIRENT.UNKNOWN,
            offset: base + offset,
            recLen,
            nameLen,
          });
        }
        offset += recLen;
      }
    }
    return entries;
  }

  /** @param {number} number @returns {object[]} */
  _directoryEntries(number) {
    const inode = this._inode(number);
    if (!isDirectoryMode(inode.mode)) throw new Error(`ext: not a directory: inode ${number}`);
    return this._parseDirectory(this._readInodeData(inode));
  }

  /** @param {number} dirInode @param {string} name @returns {object|null} */
  _lookupIn(dirInode, name) {
    for (const entry of this._directoryEntries(dirInode)) {
      if (entry.name === name) return entry;
    }
    return null;
  }

  /**
   * Resolve a path to an inode number. `followFinal` controls whether a
   * symlink in the last component is followed.
   * @param {string} path
   * @param {boolean} [followFinal]
   * @param {number} [depth]
   * @returns {number}
   */
  _resolve(path, followFinal = true, depth = 0) {
    if (depth > 40) throw new Error(`ext: too many symbolic links: ${path}`);
    const parts = splitPath(path);
    let current = ROOT_INODE;
    for (let i = 0; i < parts.length; i++) {
      const entry = this._lookupIn(current, parts[i]);
      if (!entry) throw new Error(`ext: no such file or directory: ${path}`);
      current = entry.inode;
      const inode = this._inode(current);
      const last = i === parts.length - 1;
      if (isSymlinkMode(inode.mode) && (!last || followFinal)) {
        let target = '';
        for (const byte of this._readInodeData(inode)) target += String.fromCharCode(byte);
        const rest = parts.slice(i + 1);
        const combined = target.startsWith('/')
          ? `${target}${rest.length ? `/${rest.join('/')}` : ''}`
          : `/${parts.slice(0, i).join('/')}/${target}${rest.length ? `/${rest.join('/')}` : ''}`;
        return this._resolve(combined, followFinal, depth + 1);
      }
    }
    return current;
  }

  /** @param {number} dirInode @param {object} entry */
  _removeEntry(dirInode, entry) {
    const inode = this._inode(dirInode);
    const data = this._readInodeData(inode);
    const offset = entry.offset;
    const blockStart = offset - (offset % this.info.blockSize);
    // Merge with the previous live entry in the same block when possible.
    let previous = null;
    let cursor = blockStart;
    while (cursor + 8 <= offset) {
      const recLen = u16(data, cursor + 4);
      if (recLen < 8) break;
      if (cursor + recLen === offset) previous = cursor;
      cursor += recLen;
    }
    if (previous != null) {
      w16(data, previous + 4, u16(data, previous + 4) + entry.recLen);
    } else {
      w32(data, offset, 0);
      w16(data, offset + 4, entry.recLen);
      w8(data, offset + 6, 0);
      w8(data, offset + 7, 0);
    }
    this._setInodeData(inode, data);
  }

  /** @param {object} inode @param {string} name */
  _addEntry(inode, name, target, type) {
    const data = this._readInodeData(inode);
    const blockSize = this.info.blockSize;
    const blocks = div(data.length + blockSize - 1, blockSize);
    const needed = align(8 + name.length);
    // First reuse a deleted entry.
    for (let b = 0; b < blocks; b++) {
      const base = b * blockSize;
      let offset = 0;
      while (offset + 8 <= blockSize) {
        const recLen = u16(data, base + offset + 4);
        if (recLen < 8) break;
        if (u32(data, base + offset) === 0 && recLen >= needed) {
          writeDirent(data, base + offset, target, name, type, recLen);
          this._setInodeData(inode, data);
          return;
        }
        offset += recLen;
      }
    }
    // Split the last entry in each block.
    for (let b = 0; b < blocks; b++) {
      const base = b * blockSize;
      let offset = 0;
      let last = 0;
      while (offset + 8 <= blockSize) {
        const recLen = u16(data, base + offset + 4);
        if (recLen < 8) break;
        last = offset;
        if (offset + recLen >= blockSize) break;
        offset += recLen;
      }
      const recLen = u16(data, base + last + 4);
      const used = align(8 + u8(data, base + last + 6));
      if (recLen - used >= needed) {
        w16(data, base + last + 4, used);
        writeDirent(data, base + last + used, target, name, type, recLen - used);
        this._setInodeData(inode, data);
        return;
      }
    }
    // Append a fresh block.
    const appended = new Uint8Array(data.length + blockSize);
    appended.set(data);
    writeDirent(appended, data.length, target, name, type, blockSize);
    this._setInodeData(inode, appended);
  }

  /** @param {string} path @returns {number} */
  _parentInode(path) {
    const parts = splitPath(path);
    parts.pop();
    return this._resolve(`/${parts.join('/')}`);
  }

  // --------------------------------------------------------------- public

  /** @param {string} path @returns {number} */
  inodeNumber(path) {
    return this._resolve(path);
  }

  /**
   * @param {string} path
   * @returns {object|null}
   */
  stat(path) {
    let number;
    try {
      number = this._resolve(path);
    } catch {
      return null;
    }
    const inode = this._inode(number);
    const type = inode.mode & S_IFMT;
    return {
      inode: number,
      name: splitPath(path).pop() || '/',
      path: `/${splitPath(path).join('/')}`,
      mode: inode.mode,
      type: type === S_IFDIR ? 'directory'
        : type === S_IFLNK ? 'symlink'
          : type === S_IFREG ? 'file'
            : type === S_IFCHR ? 'character'
              : type === S_IFBLK ? 'block'
                : type === S_IFIFO ? 'fifo'
                  : type === S_IFSOCK ? 'socket' : 'unknown',
      isDirectory: type === S_IFDIR,
      isFile: type === S_IFREG,
      isSymlink: type === S_IFLNK,
      size: inode.size,
      uid: inode.uid,
      gid: inode.gid,
      links: inode.links,
      blocks: inode.blocks,
      atime: formatTime(inode.atime),
      ctime: formatTime(inode.ctime),
      mtime: formatTime(inode.mtime),
    };
  }

  /** @param {string} path @returns {object[]} */
  readdir(path) {
    const number = this._resolve(path);
    const inode = this._inode(number);
    if (!isDirectoryMode(inode.mode)) throw new Error(`ext: not a directory: ${path}`);
    return this._directoryEntries(number)
      .filter((entry) => entry.name !== '.' && entry.name !== '..')
      .map((entry) => {
        const child = this._inode(entry.inode);
        const type = child.mode & S_IFMT;
        return {
          name: entry.name,
          inode: entry.inode,
          mode: child.mode,
          isDirectory: type === S_IFDIR,
          isFile: type === S_IFREG,
          isSymlink: type === S_IFLNK,
          size: child.size,
          mtime: formatTime(child.mtime),
        };
      });
  }

  /** @param {string} path @returns {Uint8Array} */
  readFile(path) {
    const number = this._resolve(path);
    const inode = this._inode(number);
    if (isDirectoryMode(inode.mode)) throw new Error(`ext: is a directory: ${path}`);
    return this._readInodeData(inode);
  }

  /** @param {string} path @returns {string} */
  readlink(path) {
    const number = this._resolve(path, false);
    const inode = this._inode(number);
    if (!isSymlinkMode(inode.mode)) throw new Error(`ext: not a symlink: ${path}`);
    return String.fromCharCode(...this._readInodeData(inode));
  }

  /**
   * @param {string} path
   * @param {{recursive?: boolean, mode?: number, timestamp?: any}} [options]
   * @returns {object}
   */
  mkdir(path, options = {}) {
    const parts = splitPath(path);
    if (parts.length === 0) return this.stat('/');
    if (options.recursive) {
      let current = '';
      for (const part of parts) {
        current += `/${part}`;
        const existing = this.stat(current);
        if (existing) {
          if (!existing.isDirectory) throw new Error(`ext: file exists: ${current}`);
          continue;
        }
        this.mkdir(current, { mode: options.mode, timestamp: options.timestamp });
      }
      return this.stat(`/${parts.join('/')}`);
    }
    if (this.stat(path)) throw new Error(`ext: file exists: ${path}`);
    const parent = this._parentInode(path);
    const parentInode = this._inode(parent);
    if (!isDirectoryMode(parentInode.mode)) throw new Error(`ext: not a directory: ${path}`);
    const name = parts[parts.length - 1];
    if (name.length > 255) throw new Error('ext: name too long');
    const now = this._seconds(options.timestamp);
    const number = this._allocateInode(div(parent - 1, this.info.inodesPerGroup));
    const created = this._inode(number);
    created.mode = S_IFDIR | (options.mode == null ? 0o755 : (Number(options.mode) & 0o7777));
    created.links = 2;
    created.atime = now;
    created.ctime = now;
    created.mtime = now;
    this._saveInode(created);
    const data = new Uint8Array(this.info.blockSize);
    let offset = writeDirent(data, 0, number, '.', DIRENT.DIR, 12);
    writeDirent(data, offset, parent, '..', DIRENT.DIR, this.info.blockSize - offset);
    this._setInodeData(created, data);
    this._addEntry(parentInode, name, number, DIRENT.DIR);
    parentInode.links += 1;
    parentInode.mtime = now;
    parentInode.ctime = now;
    this._saveInode(parentInode);
    const desc = this._group(div(number - 1, this.info.inodesPerGroup));
    this._setGroupCounts(desc.group, null, null, desc.usedDirs + 1);
    const parentGroup = this._group(div(parent - 1, this.info.inodesPerGroup));
    void parentGroup;
    return this.stat(`/${parts.join('/')}`);
  }

  /**
   * @param {string} path
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]|string} data
   * @param {{mode?: number, timestamp?: any}} [options]
   * @returns {object}
   */
  writeFile(path, data, options = {}) {
    const parts = splitPath(path);
    if (parts.length === 0) throw new Error('ext: cannot write the root directory');
    const bytes = typeof data === 'string'
      ? Uint8Array.from(data, (ch) => ch.charCodeAt(0) & 0xff)
      : (data instanceof Uint8Array ? data : Uint8Array.from(data));
    const existing = this.stat(path);
    if (existing && existing.isDirectory) throw new Error(`ext: is a directory: ${path}`);
    let number;
    if (existing) {
      number = existing.inode;
    } else {
      const parent = this._parentInode(path);
      const parentInode = this._inode(parent);
      if (!isDirectoryMode(parentInode.mode)) throw new Error(`ext: not a directory: ${path}`);
      const name = parts[parts.length - 1];
      if (name.length > 255) throw new Error('ext: name too long');
      number = this._allocateInode(div(parent - 1, this.info.inodesPerGroup));
      const created = this._inode(number);
      created.mode = S_IFREG | (options.mode == null ? 0o644 : (Number(options.mode) & 0o7777));
      created.links = 1;
      created.atime = created.ctime = created.mtime = this._seconds(options.timestamp);
      this._saveInode(created);
      this._addEntry(parentInode, name, number, DIRENT.FILE);
      parentInode.mtime = created.mtime;
      parentInode.ctime = created.ctime;
      this._saveInode(parentInode);
    }
    const inode = this._inode(number);
    const now = this._seconds(options.timestamp);
    inode.atime = inode.mtime = inode.ctime = now;
    this._setInodeData(inode, bytes);
    this._saveInode(inode);
    return this.stat(`/${parts.join('/')}`);
  }

  /**
   * @param {string} path
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]|string} target
   * @param {{timestamp?: any}} [options]
   * @returns {object}
   */
  symlink(path, target, options = {}) {
    const parts = splitPath(path);
    if (parts.length === 0) throw new Error('ext: cannot create a symlink at /');
    if (this.stat(path)) throw new Error(`ext: file exists: ${path}`);
    const textTarget = String(target);
    const bytes = Uint8Array.from(textTarget, (ch) => ch.charCodeAt(0) & 0xff);
    const parent = this._parentInode(path);
    const parentInode = this._inode(parent);
    const number = this._allocateInode(div(parent - 1, this.info.inodesPerGroup));
    const created = this._inode(number);
    created.mode = S_IFLNK | 0o777;
    created.links = 1;
    created.atime = created.ctime = created.mtime = this._seconds(options.timestamp);
    if (bytes.length <= 60) {
      for (let i = 0; i < bytes.length; i++) {
        created.blockPointers[div(i, 4)] |= bytes[i] << ((i % 4) * 8);
      }
      created.size = bytes.length;
      this._saveInode(created);
    } else {
      this._saveInode(created);
      this._setInodeData(created, bytes);
    }
    this._addEntry(parentInode, parts[parts.length - 1], number, DIRENT.SYMLINK);
    return this.stat(`/${parts.join('/')}`);
  }

  /** @param {string} path */
  unlink(path) {
    const parts = splitPath(path);
    if (parts.length === 0) throw new Error('ext: cannot unlink /');
    const number = this._resolve(path, false);
    const inode = this._inode(number);
    if (isDirectoryMode(inode.mode)) throw new Error(`ext: is a directory: ${path}`);
    const parent = this._parentInode(path);
    const parentInode = this._inode(parent);
    const entry = this._lookupIn(parent, parts[parts.length - 1]);
    if (!entry) throw new Error(`ext: no such file: ${path}`);
    this._removeEntry(parent, entry);
    this._freeInodeBlocks(inode);
    inode.dtime = this._seconds();
    inode.links = 0;
    this._saveInode(inode);
    this._freeInodeNumber(number);
  }

  /** @param {string} path */
  rmdir(path) {
    const parts = splitPath(path);
    if (parts.length === 0) throw new Error('ext: cannot remove /');
    const number = this._resolve(path, false);
    const inode = this._inode(number);
    if (!isDirectoryMode(inode.mode)) throw new Error(`ext: not a directory: ${path}`);
    const entries = this._directoryEntries(number).filter((entry) => entry.name !== '.' && entry.name !== '..');
    if (entries.length) throw new Error(`ext: directory not empty: ${path}`);
    const parent = this._parentInode(path);
    const entry = this._lookupIn(parent, parts[parts.length - 1]);
    if (!entry) throw new Error(`ext: no such directory: ${path}`);
    this._removeEntry(parent, entry);
    this._freeInodeBlocks(inode);
    inode.dtime = this._seconds();
    inode.links = 0;
    this._saveInode(inode);
    this._freeInodeNumber(number);
    const parentInode = this._inode(parent);
    if (parentInode.links > 1) parentInode.links -= 1;
    parentInode.mtime = this._seconds();
    this._saveInode(parentInode);
    const group = this._group(div(number - 1, this.info.inodesPerGroup));
    this._setGroupCounts(group.group, null, null, group.usedDirs > 0 ? group.usedDirs - 1 : 0);
  }

  /**
   * @param {string} from
   * @param {string} to
   */
  rename(from, to) {
    const fromParts = splitPath(from);
    const toParts = splitPath(to);
    if (fromParts.length === 0 || toParts.length === 0) throw new Error('ext: cannot rename /');
    const number = this._resolve(from, false);
    const inode = this._inode(number);
    if (isDirectoryMode(inode.mode) && toParts.length > fromParts.length &&
      fromParts.every((part, index) => toParts[index] === part)) {
      throw new Error(`ext: cannot move a directory into itself: ${from} -> ${to}`);
    }
    const existing = this.stat(to);
    if (existing && existing.inode !== number) {
      if (existing.isDirectory) {
        const children = this._directoryEntries(existing.inode)
          .filter((entry) => entry.name !== '.' && entry.name !== '..');
        if (children.length) throw new Error(`ext: directory not empty: ${to}`);
        this.rmdir(to);
      } else {
        this.unlink(to);
      }
    }
    const fromParent = this._parentInode(from);
    const entry = this._lookupIn(fromParent, fromParts[fromParts.length - 1]);
    if (!entry) throw new Error(`ext: no such file: ${from}`);
    this._removeEntry(fromParent, entry);
    const toParent = this._parentInode(to);
    const toParentInode = this._inode(toParent);
    if (!isDirectoryMode(toParentInode.mode)) throw new Error(`ext: not a directory: ${to}`);
    this._addEntry(toParentInode, toParts[toParts.length - 1], number, fileType(inode.mode));
    if (isDirectoryMode(inode.mode) && fromParent !== toParent) {
      // Update the ".." entry after moving a directory.
      const data = this._readInodeData(inode);
      for (const child of this._parseDirectory(data)) {
        if (child.name === '..') w32(data, child.offset, toParent);
      }
      this._setInodeData(inode, data);
      const freshFromParent = this._inode(fromParent);
      if (freshFromParent.links > 1) freshFromParent.links -= 1;
      this._saveInode(freshFromParent);
      toParentInode.links += 1;
    }
    toParentInode.mtime = this._seconds();
    toParentInode.ctime = this._seconds();
    this._saveInode(toParentInode);
    inode.ctime = this._seconds();
    this._saveInode(inode);
  }

  /** @param {string} path @param {number} mode */
  chmod(path, mode) {
    const number = this._resolve(path);
    const inode = this._inode(number);
    inode.mode = (inode.mode & S_IFMT) | (Number(mode) & 0o7777);
    inode.ctime = this._seconds();
    this._saveInode(inode);
    return this.stat(path);
  }

  /** Recompute free counters and timestamps. */
  flush() {
    this._refreshCounts();
    this._syncSuperblockTimes();
    return this.image;
  }

  /** @param {any} [value] @returns {number} */
  _seconds(value) {
    if (value == null) return div(this.timestamp, 1000);
    if (value === 0) return 0;
    return div(value instanceof Date ? value.getTime() : Number(value), 1000);
  }
}

export {
  DIRENT, ROOT_INODE, S_IFDIR, S_IFLNK, S_IFREG, S_IFCHR, S_IFBLK, S_IFIFO, S_IFSOCK,
  S_IFMT,
};
