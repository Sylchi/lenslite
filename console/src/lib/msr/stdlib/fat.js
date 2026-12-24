/**
 * Pure-JS FAT12/FAT16/FAT32 disk images.
 *
 * `FatVolume` reads an existing image (`stat`, `readdir`, `readFile`) and can
 * create directories and files (`mkdir`, `writeFile`, `unlink`, `rmdir`).
 * `formatFat()` builds a fresh image. Directory entries support VFAT long file
 * names in both directions.
 *
 * The volume is a `Uint8Array`; there is no machine filesystem access.
 */

import { randomBytes } from './random.js';
import {
  asciiText as text, readU16LE as u16, readU32LE as u32, writeU16LE as w16,
  writeU32LE as w32,
} from './bytes.js';

export const FAT_TYPE = Object.freeze({ FAT12: 12, FAT16: 16, FAT32: 32 });

const ATTR_READ_ONLY = 0x01;
const ATTR_HIDDEN = 0x02;
const ATTR_SYSTEM = 0x04;
const ATTR_VOLUME_ID = 0x08;
const ATTR_DIRECTORY = 0x10;
const ATTR_ARCHIVE = 0x20;
const ATTR_LFN = 0x0f;

const LFN_CHAR_OFFSETS = [1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30];
const SIMPLE_NAME = /^[A-Z0-9$%'\-_@~]{1,8}(\.[A-Z0-9$%'\-_@~]{0,3})?$/;

/** @param {number} a @param {number} b @returns {number} */
function min(a, b) {
  return a < b ? a : b;
}

/** @param {number} a @param {number} b @returns {number} */
function max(a, b) {
  return a > b ? a : b;
}

/** @param {number} value @param {number} divisor @returns {number} */
function div(value, divisor) {
  return (value - (value % divisor)) / divisor;
}

/** @param {number} value @param {number} divisor @returns {number} */
function ceilDiv(value, divisor) {
  return div(value + divisor - 1, divisor);
}

/** @param {number} value @returns {boolean} */
function isPowerOfTwo(value) {
  return value > 0 && (value & (value - 1)) === 0;
}

/** @param {string} text @param {number} length @returns {Uint8Array} */
function ascii(text, length) {
  const out = new Uint8Array(length).fill(0x20);
  for (let i = 0; i < text.length && i < length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

/**
 * Parse the BIOS parameter block and derive cluster geometry.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} image
 * @returns {object}
 */
export function parseFatBootSector(image) {
  const data = image instanceof Uint8Array ? image : Uint8Array.from(image);
  if (data.length < 512) throw new Error('fat: image shorter than one sector');
  if (data[510] !== 0x55 || data[511] !== 0xaa) throw new Error('fat: missing boot signature');
  const bytesPerSector = u16(data, 11);
  const sectorsPerCluster = data[13];
  const reservedSectors = u16(data, 14);
  const fatCount = data[16];
  const rootEntries = u16(data, 17);
  const totalSectors = u16(data, 19) || u32(data, 32);
  const media = data[21];
  const fatSize = u16(data, 22) || u32(data, 36);
  if (!isPowerOfTwo(bytesPerSector) || bytesPerSector < 128 || bytesPerSector > 4096) {
    throw new Error('fat: invalid bytes-per-sector');
  }
  if (!isPowerOfTwo(sectorsPerCluster) || sectorsPerCluster === 0) {
    throw new Error('fat: invalid sectors-per-cluster');
  }
  if (reservedSectors === 0 || fatCount === 0 || fatSize === 0 || totalSectors === 0) {
    throw new Error('fat: invalid BPB');
  }
  const rootDirSectors = ceilDiv(rootEntries * 32, bytesPerSector);
  const firstDataSector = reservedSectors + fatCount * fatSize + rootDirSectors;
  if (firstDataSector >= totalSectors) throw new Error('fat: no data region');
  const dataSectors = totalSectors - firstDataSector;
  const clusterCount = div(dataSectors, sectorsPerCluster);
  const fatType = clusterCount < 4085 ? 12 : clusterCount < 65525 ? 16 : 32;
  if (fatType === 32 && rootEntries !== 0) throw new Error('fat: FAT32 root entry count must be zero');
  return {
    image: data,
    bytesPerSector,
    sectorsPerCluster,
    clusterBytes: bytesPerSector * sectorsPerCluster,
    reservedSectors,
    fatCount,
    fatSize,
    rootEntries,
    rootDirSectors,
    rootDirBytes: rootDirSectors * bytesPerSector,
    totalSectors,
    media,
    fatType,
    rootCluster: fatType === 32 ? u32(data, 44) : 0,
    firstDataSector,
    clusterCount,
    fatOffset: reservedSectors * bytesPerSector,
    rootDirOffset: (reservedSectors + fatCount * fatSize) * bytesPerSector,
    dataOffset: firstDataSector * bytesPerSector,
    serial: u32(data, 67),
    volumeLabel: text(data, 71, 11).trim(),
    oem: text(data, 3, 8),
  };
}

/** @param {object} info @param {number} cluster @returns {number} */
function fatEntry(info, cluster) {
  const data = info.image;
  if (cluster < 0 || cluster >= info.clusterCount + 2) throw new Error('fat: cluster out of range');
  if (info.fatType === 12) {
    const offset = info.fatOffset + cluster + div(cluster, 2);
    const value = u16(data, offset);
    return (cluster & 1) ? (value >>> 4) : (value & 0x0fff);
  }
  if (info.fatType === 16) return u16(data, info.fatOffset + cluster * 2);
  return u32(data, info.fatOffset + cluster * 4) & 0x0fffffff;
}

/** @param {object} info @param {number} cluster @returns {boolean} */
function isEndOfChain(info, cluster) {
  if (info.fatType === 12) return cluster >= 0x0ff8;
  if (info.fatType === 16) return cluster >= 0xfff8;
  return cluster >= 0x0ffffff8;
}

/** @param {object} info @param {number} cluster @returns {number} */
function endOfChain(info) {
  if (info.fatType === 12) return 0x0fff;
  if (info.fatType === 16) return 0xffff;
  return 0x0fffffff;
}

/** @param {object} info @param {number} cluster @param {number} value */
function setFatEntry(info, cluster, value) {
  const data = info.image;
  if (info.fatType === 12) {
    const offset = info.fatOffset + cluster + div(cluster, 2);
    for (let copy = 0; copy < info.fatCount; copy++) {
      const at = offset + copy * info.fatSize * info.bytesPerSector;
      const current = u16(data, at);
      const next = (cluster & 1)
        ? ((current & 0x000f) | ((value & 0x0fff) << 4))
        : ((current & 0xf000) | (value & 0x0fff));
      w16(data, at, next);
    }
  } else if (info.fatType === 16) {
    for (let copy = 0; copy < info.fatCount; copy++) {
      w16(data, info.fatOffset + copy * info.fatSize * info.bytesPerSector + cluster * 2, value);
    }
  } else {
    for (let copy = 0; copy < info.fatCount; copy++) {
      const at = info.fatOffset + copy * info.fatSize * info.bytesPerSector + cluster * 4;
      w32(data, at, value & 0x0fffffff);
    }
  }
}

/** @param {Uint8Array} name 11-byte short name @returns {number} */
function shortNameChecksum(name) {
  let sum = 0;
  for (let i = 0; i < 11; i++) {
    sum = (((sum & 1) << 7) + (sum >>> 1) + name[i]) & 0xff;
  }
  return sum;
}

/** @param {Uint8Array} name @returns {string|null} */
function decodeShortName(name, ntReserved) {
  if (name[0] === 0x00) return null;
  const first = name[0] === 0x05 ? 0xe5 : name[0];
  let base = '';
  for (let i = 0; i < 8; i++) {
    const byte = i === 0 ? first : name[i];
    if (byte === 0x20 || byte === 0) break;
    base += String.fromCharCode(byte);
  }
  let ext = '';
  for (let i = 8; i < 11; i++) {
    if (name[i] === 0x20 || name[i] === 0) break;
    ext += String.fromCharCode(name[i]);
  }
  if (ntReserved & 0x08) base = base.toLowerCase();
  if (ntReserved & 0x10) ext = ext.toLowerCase();
  return ext ? `${base}.${ext}` : base;
}

/** @param {string} name @returns {Uint8Array|null} */
function encodeSimpleName(name) {
  const raw = String(name).toUpperCase();
  const dot = raw.indexOf('.');
  const base = dot < 0 ? raw : raw.slice(0, dot);
  const ext = dot < 0 ? '' : raw.slice(dot + 1);
  const out = new Uint8Array(11).fill(0x20);
  for (let i = 0; i < base.length && i < 8; i++) out[i] = base.charCodeAt(i) & 0xff;
  for (let i = 0; i < ext.length && i < 3; i++) out[8 + i] = ext.charCodeAt(i) & 0xff;
  return out;
}

/**
 * A name fits in an 8.3 short entry without losing case when each part is
 * entirely upper or entirely lower case (the latter uses the NT case bits).
 * @param {string} name @returns {boolean}
 */
function isSimpleName(name) {
  const raw = String(name);
  if (raw.length > 12 || !SIMPLE_NAME.test(raw.toUpperCase())) return false;
  const dot = raw.indexOf('.');
  const base = dot < 0 ? raw : raw.slice(0, dot);
  const ext = dot < 0 ? '' : raw.slice(dot + 1);
  return (base === base.toLowerCase() || base === base.toUpperCase()) &&
    (ext === ext.toLowerCase() || ext === ext.toUpperCase());
}

/** @param {string} name @returns {number} NT reserved byte with case flags */
function caseFlags(name) {
  const dot = name.indexOf('.');
  const base = dot < 0 ? name : name.slice(0, dot);
  const ext = dot < 0 ? '' : name.slice(dot + 1);
  let flags = 0;
  if (base && base === base.toLowerCase() && base !== base.toUpperCase()) flags |= 0x08;
  if (ext && ext === ext.toLowerCase() && ext !== ext.toUpperCase()) flags |= 0x10;
  return flags;
}

/** @param {string} name @param {Set<string>} used @returns {Uint8Array} */
function makeShortName(name, used) {
  if (isSimpleName(name)) {
    const encoded = encodeSimpleName(name);
    const key = text(encoded, 0, 11);
    if (!used.has(key)) return encoded;
  }
  const dot = name.lastIndexOf('.');
  let base = (dot < 0 ? name : name.slice(0, dot)).toUpperCase().replace(/[^A-Z0-9]/g, '');
  let ext = dot < 0 ? '' : name.slice(dot + 1).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3);
  if (!base) base = 'FILE';
  for (let n = 1; n < 100000; n++) {
    const suffix = `~${n}`;
    const room = 8 - suffix.length;
    const candidate = (base.slice(0, room > 0 ? room : 1) + suffix).slice(0, 8);
    const out = new Uint8Array(11).fill(0x20);
    for (let i = 0; i < candidate.length; i++) out[i] = candidate.charCodeAt(i);
    for (let i = 0; i < ext.length; i++) out[8 + i] = ext.charCodeAt(i);
    const key = text(out, 0, 11);
    if (!used.has(key)) return out;
  }
  throw new Error('fat: cannot allocate a short name');
}

/** @param {string} name @returns {number} */
function lfnChecksum(name) {
  return shortNameChecksum(name);
}

/**
 * Build the physical LFN entry bytes for a name, already in on-disk order.
 * @param {string} name
 * @param {Uint8Array} shortName
 * @returns {Uint8Array[]}
 */
function buildLfnEntries(name, shortName) {
  const units = [];
  for (let i = 0; i < name.length; i++) units.push(name.charCodeAt(i));
  if (units.length > 255) throw new Error('fat: file name too long');
  const count = ceilDiv(units.length + 1, 13);
  const checksum = lfnChecksum(shortName);
  const entries = [];
  for (let seq = count; seq >= 1; seq--) {
    const entry = new Uint8Array(32);
    entry[0] = seq | (seq === count ? 0x40 : 0);
    entry[11] = ATTR_LFN;
    entry[13] = checksum;
    const chunk = units.slice((seq - 1) * 13, seq * 13);
    const values = chunk.slice();
    if (seq === count) values.push(0);
    while (values.length < 13) values.push(0xffff);
    for (let i = 0; i < 13; i++) {
      const value = values[i];
      const at = LFN_CHAR_OFFSETS[i];
      entry[at] = value & 0xff;
      entry[at + 1] = (value >>> 8) & 0xff;
    }
    entries.push(entry);
  }
  return entries;
}

/** @param {Uint8Array} image @param {number} offset @returns {number[]} */
function readLfnChunk(image, offset) {
  const units = [];
  for (const at of LFN_CHAR_OFFSETS) {
    const value = u16(image, offset + at);
    if (value === 0x0000 || value === 0xffff) break;
    units.push(value);
  }
  return units;
}

/** @param {Date} date @returns {{date: number, time: number}} */
function fatTimestamp(date) {
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = div(date.getSeconds(), 2);
  if (year < 1980) return { date: (1 << 5) | 1, time: 0 };
  return {
    date: ((year - 1980) << 9) | (month << 5) | day,
    time: (hours << 11) | (minutes << 5) | seconds,
  };
}

/** @param {Uint8Array} image @param {number} offset @returns {{date: number, time: number}} */
function readTimestamp(image, offset) {
  return { date: u16(image, offset + 24), time: u16(image, offset + 22) };
}

/** @param {string} path @returns {string[]} */
function splitPath(path) {
  const parts = [];
  for (const part of String(path).replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts;
}

/** @param {{date: number, time: number}} stamp @returns {string|null} */
function formatTimestamp(stamp) {
  if (!stamp.date) return null;
  const year = 1980 + ((stamp.date >>> 9) & 0x7f);
  const month = (stamp.date >>> 5) & 0x0f;
  const day = stamp.date & 0x1f;
  const hours = (stamp.time >>> 11) & 0x1f;
  const minutes = (stamp.time >>> 5) & 0x3f;
  const seconds = (stamp.time & 0x1f) * 2;
  const pad = (value) => String(value).padStart(2, '0');
  return `${year}-${pad(month)}-${pad(day)}T${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

/**
 * Format a new FAT image.
 * @param {object} [options]
 * @returns {Uint8Array}
 */
export function formatFat(options = {}) {
  const bytesPerSector = options.bytesPerSector == null ? 512 : Number(options.bytesPerSector);
  const size = options.size == null ? 16 * 1024 * 1024 : Number(options.size);
  const totalSectors = options.totalSectors == null
    ? div(size, bytesPerSector) : Number(options.totalSectors);
  if (!Number.isInteger(totalSectors) || totalSectors <= 0) throw new RangeError('fat: invalid size');
  if (totalSectors > 0xffffffff) throw new RangeError('fat: image too large');

  let fatType = options.fatType == null ? 16 : Number(options.fatType);
  if (fatType === 0 || fatType === 'auto') fatType = totalSectors > 70000 ? 32 : 16;
  if (fatType !== 12 && fatType !== 16 && fatType !== 32) {
    throw new RangeError('fat: fatType must be 12, 16 or 32');
  }
  const rootEntries = fatType === 32 ? 0 : Number(options.rootEntries == null ? 512 : options.rootEntries);
  const reservedSectors = fatType === 32 ? 32 : 1;
  const fatCount = Number(options.fatCount == null ? 2 : options.fatCount);
  const media = options.media == null ? 0xf8 : Number(options.media) & 0xff;
  const rootDirSectors = ceilDiv(rootEntries * 32, bytesPerSector);

  const layout = (sectorsPerCluster) => {
    let fatSize = 1;
    for (let i = 0; i < 64; i++) {
      const firstData = reservedSectors + fatCount * fatSize + rootDirSectors;
      if (firstData >= totalSectors) return null;
      const clusterCount = div(totalSectors - firstData, sectorsPerCluster);
      const entries = clusterCount + 2;
      const needed = ceilDiv(ceilDiv(entries * fatType, 8), bytesPerSector);
      // `needed` can oscillate between two values; stop as soon as the
      // current table is large enough for the clusters it leaves.
      if (needed <= fatSize) {
        return { sectorsPerCluster, fatSize, clusterCount, firstData };
      }
      fatSize = needed;
    }
    return null;
  };

  const validCount = (count) => {
    if (fatType === 12) return count > 0 && count < 4085;
    if (fatType === 16) return count >= 4085 && count < 65525;
    return count >= 65525;
  };

  let chosen = null;
  const requestedSpc = options.sectorsPerCluster == null ? 0 : Number(options.sectorsPerCluster);
  if (requestedSpc) {
    if (!isPowerOfTwo(requestedSpc)) throw new Error('fat: sectorsPerCluster must be a power of two');
    chosen = layout(requestedSpc);
    if (!chosen || !validCount(chosen.clusterCount)) {
      throw new Error(`fat: image geometry does not fit FAT${fatType}`);
    }
  } else {
    for (let spc = 1; spc <= 128; spc <<= 1) {
      const candidate = layout(spc);
      if (candidate && validCount(candidate.clusterCount)) {
        chosen = candidate;
        break;
      }
    }
    if (!chosen) throw new Error(`fat: image size does not fit FAT${fatType}`);
  }

  const image = new Uint8Array(totalSectors * bytesPerSector);
  const info = {
    image,
    bytesPerSector,
    sectorsPerCluster: chosen.sectorsPerCluster,
    clusterBytes: bytesPerSector * chosen.sectorsPerCluster,
    reservedSectors,
    fatCount,
    fatSize: chosen.fatSize,
    rootEntries,
    rootDirSectors,
    rootDirBytes: rootDirSectors * bytesPerSector,
    totalSectors,
    media,
    fatType,
    rootCluster: fatType === 32 ? 2 : 0,
    firstDataSector: chosen.firstData,
    clusterCount: chosen.clusterCount,
    fatOffset: reservedSectors * bytesPerSector,
    rootDirOffset: (reservedSectors + fatCount * chosen.fatSize) * bytesPerSector,
    dataOffset: chosen.firstData * bytesPerSector,
  };

  const boot = image;
  boot.set(fatType === 32 ? [0xeb, 0x76, 0x90] : [0xeb, 0x3c, 0x90], 0);
  boot.set(ascii(options.oem || 'MSR', 8), 3);
  w16(boot, 11, bytesPerSector);
  boot[13] = chosen.sectorsPerCluster;
  w16(boot, 14, reservedSectors);
  boot[16] = fatCount;
  w16(boot, 17, rootEntries);
  if (totalSectors < 0x10000) w16(boot, 19, totalSectors); else w32(boot, 32, totalSectors);
  boot[21] = media;
  if (fatType === 32) {
    w16(boot, 22, 0);
    w32(boot, 36, chosen.fatSize);
    w32(boot, 44, 2);
    w16(boot, 48, 1);
    w16(boot, 50, 6);
  } else {
    w16(boot, 22, chosen.fatSize);
  }
  boot[24] = 63;
  boot[26] = 255;
  const serial = options.serial == null ? randomBytes(4) : Uint8Array.from(options.serial);
  if (fatType === 32) {
    // Extended boot signature and label live at the FAT32 offsets.
    boot[66] = 0x29;
    w32(boot, 67, u32(serial, 0));
    boot.set(ascii((options.volumeLabel || 'MSR').slice(0, 11).toUpperCase(), 11), 71);
    boot.set(ascii('FAT32', 8), 82);
  } else {
    boot[38] = 0x29;
    w32(boot, 39, u32(serial, 0));
    boot.set(ascii((options.volumeLabel || 'MSR').slice(0, 11).toUpperCase(), 11), 43);
    boot.set(ascii(fatType === 12 ? 'FAT12' : 'FAT16', 8), 54);
  }
  boot[510] = 0x55;
  boot[511] = 0xaa;

  // FAT headers: media descriptor plus reserved/end markers.
  const entry0 = fatType === 32 ? 0x0fffff00 | media : fatType === 16 ? 0xff00 | media : 0xf00 | media;
  const entry1 = fatType === 32 ? 0x0fffffff : fatType === 16 ? 0xffff : 0x0fff;
  setFatEntry(info, 0, entry0);
  setFatEntry(info, 1, entry1);

  if (fatType === 32) {
    setFatEntry(info, 2, endOfChain(info));
    const fsinfo = 1 * bytesPerSector;
    w32(boot, fsinfo, 0x41615252);
    w32(boot, fsinfo + 484, 0x61417272);
    w32(boot, fsinfo + 488, max(0, info.clusterCount - 1));
    w32(boot, fsinfo + 492, 3);
    boot[fsinfo + 510] = 0x55;
    boot[fsinfo + 511] = 0xaa;
    // Backup boot sector and FSInfo.
    const backup = 6 * bytesPerSector;
    image.copyWithin(backup, 0, bytesPerSector);
    image.copyWithin(backup + bytesPerSector, fsinfo, fsinfo + bytesPerSector);
  }

  const volume = new FatVolume(image, { info });
  if (options.volumeLabel) {
    const label = new Uint8Array(32);
    label.set(ascii(options.volumeLabel.slice(0, 11).toUpperCase(), 11), 0);
    label[11] = ATTR_VOLUME_ID;
    const stamp = fatTimestamp(options.timestamp == null ? new Date() : new Date(options.timestamp));
    w16(label, 24, stamp.date);
    w16(label, 22, stamp.time);
    const root = volume.root;
    const slots = volume._slots(root);
    if (slots.length) image.set(label, slots[0]);
  }
  return image;
}

/**
 * A FAT volume backed by a mutable image.
 */
export class FatVolume {
  /**
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} image
   * @param {{info?: object, timestamp?: any}} [options]
   */
  constructor(image, options = {}) {
    this.image = image instanceof Uint8Array ? image : Uint8Array.from(image);
    this.info = options.info || parseFatBootSector(this.image);
    this.timestamp = options.timestamp == null ? new Date() : new Date(options.timestamp);
    this.nextFree = 2;
    /** @type {number|null} cached free-cluster count */
    this._freeClusterCount = null;
    this.root = {
      isRoot: true,
      isDirectory: true,
      name: '/',
      firstCluster: this.info.fatType === 32 ? this.info.rootCluster : 0,
      size: 0,
      attributes: ATTR_DIRECTORY,
    };
  }

  /** @param {object} [options] @returns {FatVolume} */
  static format(options = {}) {
    return new FatVolume(formatFat(options));
  }

  /** @returns {number} */
  get totalClusters() {
    return this.info.clusterCount;
  }

  /** @returns {number} */
  get freeClusters() {
    if (this._freeClusterCount == null) {
      let free = 0;
      for (let cluster = 2; cluster < this.info.clusterCount + 2; cluster++) {
        if (fatEntry(this.info, cluster) === 0) free++;
      }
      this._freeClusterCount = free;
    }
    return this._freeClusterCount;
  }

  /** @param {number} cluster @returns {number} */
  _offset(cluster) {
    if (cluster < 2 || cluster >= this.info.clusterCount + 2) throw new Error('fat: invalid cluster');
    return this.info.dataOffset + (cluster - 2) * this.info.clusterBytes;
  }

  /** @param {number} cluster @returns {number[]} */
  _chain(cluster) {
    const out = [];
    let current = cluster;
    const guard = this.info.clusterCount + 2;
    while (current >= 2 && !isEndOfChain(this.info, current)) {
      out.push(current);
      current = fatEntry(this.info, current);
      if (out.length > guard) throw new Error('fat: cluster chain loop');
    }
    return out;
  }

  /** @param {number} cluster */
  _zero(cluster) {
    this.image.fill(0, this._offset(cluster), this._offset(cluster) + this.info.clusterBytes);
  }

  /** @returns {number} */
  _allocate() {
    const last = this.info.clusterCount + 1;
    for (let attempts = 0; attempts < this.info.clusterCount; attempts++) {
      let cluster = this.nextFree;
      if (cluster < 2 || cluster > last) cluster = 2;
      if (fatEntry(this.info, cluster) === 0) {
        this.nextFree = cluster + 1 > last ? 2 : cluster + 1;
        setFatEntry(this.info, cluster, endOfChain(this.info));
        if (this._freeClusterCount != null) this._freeClusterCount -= 1;
        this._zero(cluster);
        this._updateFsInfo();
        return cluster;
      }
      this.nextFree = cluster + 1;
    }
    throw new Error('fat: no free clusters');
  }

  /** @param {number} start */
  _freeChain(start) {
    if (start < 2) return;
    const chain = this._chain(start);
    for (const cluster of chain) setFatEntry(this.info, cluster, 0);
    if (this._freeClusterCount != null) this._freeClusterCount += chain.length;
    this.nextFree = 2;
    this._updateFsInfo();
  }

  _updateFsInfo() {
    if (this.info.fatType !== 32) return;
    const offset = this.info.bytesPerSector * 1;
    if (offset + 512 > this.image.length) return;
    if (u32(this.image, offset) !== 0x41615252) return;
    const free = this.freeClusters;
    w32(this.image, offset + 488, free);
    w32(this.image, offset + 492, this.nextFree);
  }

  /** @param {object} dir @returns {object[]} */
  _spans(dir) {
    if (dir.isRoot && this.info.fatType !== 32) {
      return [{
        offset: this.info.rootDirOffset,
        length: this.info.rootDirBytes,
        cluster: 0,
      }];
    }
    if (!dir.firstCluster) return [];
    return this._chain(dir.firstCluster).map((cluster) => ({
      offset: this._offset(cluster),
      length: this.info.clusterBytes,
      cluster,
    }));
  }

  /** @param {object} dir @returns {number[]} */
  _slots(dir) {
    const slots = [];
    for (const span of this._spans(dir)) {
      for (let offset = span.offset; offset + 32 <= span.offset + span.length; offset += 32) {
        slots.push(offset);
      }
    }
    return slots;
  }

  /** @param {object} dir @returns {object[]} */
  _readDirectory(dir) {
    const entries = [];
    let lfnEntries = [];
    for (const slot of this._slots(dir)) {
      const first = this.image[slot];
      if (first === 0x00) break;
      if (first === 0xe5) {
        lfnEntries = [];
        continue;
      }
      const attributes = this.image[slot + 11];
      if (attributes === ATTR_LFN) {
        lfnEntries.push({
          seq: first & 0x1f,
          last: (first & 0x40) !== 0,
          checksum: this.image[slot + 13],
          units: readLfnChunk(this.image, slot),
          offset: slot,
        });
        continue;
      }
      const shortName = this.image.subarray(slot, slot + 11);
      const shortText = decodeShortName(shortName, this.image[slot + 12]) || '';
      let name = shortText;
      let lfnOffsets = [];
      if (lfnEntries.length) {
        const checksum = shortNameChecksum(shortName);
        const valid = lfnEntries.every((entry) => entry.checksum === checksum);
        if (valid) {
          const sorted = lfnEntries.slice().sort((a, b) => a.seq - b.seq);
          const units = [];
          for (const entry of sorted) units.push(...entry.units);
          try {
            name = String.fromCharCode(...units);
          } catch {
            name = shortText;
          }
          lfnOffsets = lfnEntries.map((entry) => entry.offset);
        }
        lfnEntries = [];
      }
      if (attributes & ATTR_VOLUME_ID) continue;
      const high = u16(this.image, slot + 20);
      const low = u16(this.image, slot + 26);
      const firstCluster = (high << 16) | low;
      const entry = {
        name,
        shortName: shortText,
        attributes,
        isDirectory: (attributes & ATTR_DIRECTORY) !== 0,
        isFile: (attributes & ATTR_DIRECTORY) === 0,
        firstCluster,
        size: u32(this.image, slot + 28),
        offset: slot,
        lfnOffsets,
        timestamp: readTimestamp(this.image, slot),
        mtime: formatTimestamp(readTimestamp(this.image, slot)),
        _dir: dir,
      };
      if (name !== '.' && name !== '..') entries.push(entry);
    }
    return entries;
  }

  /** @param {string} path @returns {object} */
  _lookup(path) {
    const parts = splitPath(path);
    let current = this.root;
    for (const part of parts) {
      if (!current.isDirectory) return null;
      const entries = this._readDirectory(current);
      const found = entries.find((entry) => entry.name.toLowerCase() === part.toLowerCase() ||
        entry.shortName.toLowerCase() === part.toLowerCase());
      if (!found) return null;
      current = found;
    }
    return current;
  }

  /** @param {string} path @returns {object} */
  _parent(path) {
    const parts = splitPath(path);
    if (parts.length === 0) throw new Error('fat: operation on the root directory');
    const name = parts.pop();
    const parentPath = `/${parts.join('/')}`;
    const parent = this._lookup(parentPath);
    if (!parent || !parent.isDirectory) throw new Error(`fat: no such directory: ${parentPath}`);
    return { parent, name };
  }

  /** @param {object} parent @param {string} name @returns {object|null} */
  _find(parent, name) {
    return this._readDirectory(parent).find((entry) =>
      entry.name.toLowerCase() === name.toLowerCase() ||
      entry.shortName.toLowerCase() === name.toLowerCase()) || null;
  }

  /** @param {object} parent @param {number} count @returns {number[]} */
  _freeSlots(parent, count) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const slots = this._slots(parent);
      let run = [];
      for (const slot of slots) {
        const first = this.image[slot];
        if (first === 0x00 || first === 0xe5) {
          run.push(slot);
          if (run.length === count) return run;
        } else {
          run = [];
        }
      }
      if (parent.isRoot && this.info.fatType !== 32) break;
      this._growDirectory(parent);
    }
    throw new Error('fat: directory is full');
  }

  /** @param {object} parent */
  _growDirectory(parent) {
    const chain = this._chain(parent.firstCluster);
    if (!chain.length) throw new Error('fat: cannot grow empty directory');
    const last = chain[chain.length - 1];
    const next = this._allocate();
    setFatEntry(this.info, last, next);
  }

  /** @param {object} parent @param {string} name @param {number} attributes @param {number} firstCluster @param {number} size @param {{date:number,time:number}} stamp */
  _insertEntry(parent, name, attributes, firstCluster, size, stamp) {
    const existing = this._readDirectory(parent);
    const used = new Set();
    for (const entry of existing) {
      const encoded = encodeSimpleName(entry.shortName);
      used.add(text(encoded, 0, 11));
    }
    const shortName = makeShortName(name, used);
    const lfnEntries = isSimpleName(name) ? [] : buildLfnEntries(name, shortName);
    const slots = this._freeSlots(parent, lfnEntries.length + 1);
    let index = 0;
    for (const entry of lfnEntries) {
      this.image.set(entry, slots[index++]);
    }
    const entry = new Uint8Array(32);
    entry.set(shortName, 0);
    entry[11] = attributes;
    entry[12] = caseFlags(name);
    w16(entry, 14, stamp.time);
    w16(entry, 16, stamp.date);
    w16(entry, 18, stamp.date);
    w16(entry, 22, stamp.time);
    w16(entry, 24, stamp.date);
    w16(entry, 20, (firstCluster >>> 16) & 0xffff);
    w16(entry, 26, firstCluster & 0xffff);
    w32(entry, 28, size);
    this.image.set(entry, slots[index]);
    return { offset: slots[index], shortName, lfnOffsets: slots.slice(0, index) };
  }

  /** @param {object} entry @param {number} firstCluster @param {number} size */
  _updateEntry(entry, firstCluster, size) {
    w16(this.image, entry.offset + 20, (firstCluster >>> 16) & 0xffff);
    w16(this.image, entry.offset + 26, firstCluster & 0xffff);
    w32(this.image, entry.offset + 28, size);
    entry.firstCluster = firstCluster;
    entry.size = size;
  }

  /** @param {object} entry */
  _deleteEntry(entry) {
    this.image[entry.offset] = 0xe5;
    for (const offset of entry.lfnOffsets) this.image[offset] = 0xe5;
  }

  /** @param {any} data @returns {number} */
  _writeChain(data) {
    const bytes = data instanceof Uint8Array ? data : Uint8Array.from(data);
    if (bytes.length === 0) return 0;
    let first = 0;
    let previous = 0;
    let offset = 0;
    while (offset < bytes.length) {
      const cluster = this._allocate();
      if (!first) first = cluster;
      if (previous) setFatEntry(this.info, previous, cluster);
      const at = this._offset(cluster);
      const take = min(this.info.clusterBytes, bytes.length - offset);
      this.image.set(bytes.subarray(offset, offset + take), at);
      offset += take;
      previous = cluster;
    }
    return first;
  }

  /**
   * @param {string} path
   * @returns {object|null}
   */
  stat(path) {
    const entry = this._lookup(path);
    if (!entry) return null;
    return {
      name: entry.name,
      path: `/${splitPath(path).join('/')}`,
      size: entry.size,
      isDirectory: entry.isDirectory,
      isFile: entry.isFile,
      attributes: entry.attributes,
      mtime: entry.mtime,
      firstCluster: entry.firstCluster,
    };
  }

  /** @param {string} path @returns {object[]} */
  readdir(path) {
    const entry = this._lookup(path);
    if (!entry) throw new Error(`fat: no such directory: ${path}`);
    if (!entry.isDirectory) throw new Error(`fat: not a directory: ${path}`);
    return this._readDirectory(entry).map((child) => ({
      name: child.name,
      size: child.size,
      isDirectory: child.isDirectory,
      isFile: child.isFile,
      attributes: child.attributes,
      mtime: child.mtime,
      firstCluster: child.firstCluster,
    }));
  }

  /** @param {string} path @returns {Uint8Array} */
  readFile(path) {
    const entry = this._lookup(path);
    if (!entry) throw new Error(`fat: no such file: ${path}`);
    if (entry.isDirectory) throw new Error(`fat: is a directory: ${path}`);
    if (entry.size === 0) return new Uint8Array(0);
    if (!entry.firstCluster) throw new Error('fat: file has no data cluster');
    const out = new Uint8Array(entry.size);
    let offset = 0;
    for (const cluster of this._chain(entry.firstCluster)) {
      const at = this._offset(cluster);
      const take = min(this.info.clusterBytes, entry.size - offset);
      out.set(this.image.subarray(at, at + take), offset);
      offset += take;
      if (offset >= entry.size) break;
    }
    if (offset < entry.size) throw new Error('fat: truncated cluster chain');
    return out;
  }

  /**
   * Create a directory (and its missing parents when `recursive` is true).
   * @param {string} path
   * @param {{recursive?: boolean, timestamp?: any}} [options]
   * @returns {object}
   */
  mkdir(path, options = {}) {
    const parts = splitPath(path);
    if (parts.length === 0) return this.stat('/');
    if (options.recursive) {
      let current = '';
      for (const part of parts) {
        current += `/${part}`;
        if (!this._lookup(current)) this.mkdir(current, { timestamp: options.timestamp });
      }
      return this.stat(`/${parts.join('/')}`);
    }
    const existing = this._lookup(path);
    if (existing) {
      if (existing.isDirectory) return this.stat(path);
      throw new Error(`fat: file exists: ${path}`);
    }
    const { parent, name } = this._parent(path);
    const cluster = this._allocate();
    const stamp = fatTimestamp(options.timestamp == null ? this.timestamp : new Date(options.timestamp));
    const at = this._offset(cluster);
    const dot = new Uint8Array(32);
    dot.set(ascii('.', 11), 0);
    dot[11] = ATTR_DIRECTORY;
    w16(dot, 26, cluster & 0xffff);
    w16(dot, 20, (cluster >>> 16) & 0xffff);
    const dotdot = new Uint8Array(32);
    dotdot.set(ascii('..', 11), 0);
    dotdot[11] = ATTR_DIRECTORY;
    const parentCluster = parent.isRoot ? 0 : parent.firstCluster;
    w16(dotdot, 26, parentCluster & 0xffff);
    w16(dotdot, 20, (parentCluster >>> 16) & 0xffff);
    this.image.set(dot, at);
    this.image.set(dotdot, at + 32);
    this._insertEntry(parent, name, ATTR_DIRECTORY, cluster, 0, stamp);
    return this.stat(`/${parts.join('/')}`);
  }

  /**
   * Write a file, creating it if needed.
   * @param {string} path
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} data
   * @param {{timestamp?: any}} [options]
   * @returns {object}
   */
  writeFile(path, data, options = {}) {
    const bytes = data instanceof Uint8Array ? data : Uint8Array.from(data);
    const parts = splitPath(path);
    if (parts.length === 0) throw new Error('fat: cannot write the root directory');
    const parentName = `/${parts.slice(0, -1).join('/')}`;
    const parent = this._lookup(parentName);
    if (!parent || !parent.isDirectory) throw new Error(`fat: no such directory: ${parentName}`);
    const name = parts[parts.length - 1];
    let entry = this._find(parent, name);
    if (entry && entry.isDirectory) throw new Error(`fat: is a directory: ${path}`);
    if (entry) this._freeChain(entry.firstCluster);
    const first = this._writeChain(bytes);
    const stamp = fatTimestamp(options.timestamp == null ? this.timestamp : new Date(options.timestamp));
    if (entry) {
      this._updateEntry(entry, first, bytes.length);
    } else {
      const inserted = this._insertEntry(parent, name, ATTR_ARCHIVE, first, bytes.length, stamp);
      entry = { offset: inserted.offset, firstCluster: first, size: bytes.length, name };
    }
    return this.stat(`/${parts.join('/')}`);
  }

  /** @param {string} path */
  unlink(path) {
    const entry = this._lookup(path);
    if (!entry) throw new Error(`fat: no such file: ${path}`);
    if (entry.isDirectory) throw new Error(`fat: is a directory: ${path}`);
    this._freeChain(entry.firstCluster);
    this._deleteEntry(entry);
  }

  /** @param {string} path */
  rmdir(path) {
    const parts = splitPath(path);
    if (parts.length === 0) throw new Error('fat: cannot remove the root directory');
    const entry = this._lookup(path);
    if (!entry) throw new Error(`fat: no such directory: ${path}`);
    if (!entry.isDirectory) throw new Error(`fat: not a directory: ${path}`);
    if (this._readDirectory(entry).length) throw new Error(`fat: directory not empty: ${path}`);
    this._freeChain(entry.firstCluster);
    this._deleteEntry(entry);
  }

  /**
   * Rename a file or directory in place.
   * @param {string} from
   * @param {string} to
   */
  rename(from, to) {
    const fromParts = splitPath(from);
    const toParts = splitPath(to);
    const entry = this._lookup(from);
    if (!entry) throw new Error(`fat: no such file: ${from}`);
    if (entry.isDirectory && toParts.length > fromParts.length &&
      fromParts.every((part, index) => toParts[index] === part)) {
      throw new Error(`fat: cannot move a directory into itself: ${from} -> ${to}`);
    }
    const target = this._parent(to);
    if (this._find(target.parent, target.name)) throw new Error(`fat: target exists: ${to}`);
    const stamp = fatTimestamp(this.timestamp);
    const inserted = this._insertEntry(
      target.parent, target.name, entry.attributes, entry.firstCluster, entry.size, stamp,
    );
    if (entry.isDirectory && entry.firstCluster) {
      // Keep the moved directory's ".." entry pointing at its new parent.
      const at = this._offset(entry.firstCluster) + 32;
      const parentCluster = target.parent.isRoot ? 0 : target.parent.firstCluster;
      w16(this.image, at + 20, (parentCluster >>> 16) & 0xffff);
      w16(this.image, at + 26, parentCluster & 0xffff);
    }
    this._deleteEntry(entry);
    return inserted;
  }

  /** Recompute and sync FAT32 FSInfo. */
  flush() {
    this._updateFsInfo();
    return this.image;
  }
}

export {
  ATTR_ARCHIVE, ATTR_DIRECTORY, ATTR_HIDDEN, ATTR_READ_ONLY, ATTR_SYSTEM,
  ATTR_VOLUME_ID,
};
