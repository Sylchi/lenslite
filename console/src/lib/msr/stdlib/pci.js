/**
 * Pure-JS PCI/PCIe configuration-space codecs.
 *
 * The module is deliberately transport-free: it encodes the legacy
 * CONFIG_ADDRESS/CONFIG_DATA pair and the ECAM (MMCONFIG) address, but it does
 * not perform machine I/O. A UEFI PCI I/O protocol or a memory-mapped ECAM window
 * can hand the bytes to the functions below.
 *
 * Configuration space is little-endian in both the legacy and ECAM views.
 * Helpers that walk capabilities or BARs validate offsets and throw on a
 * truncated or looping structure instead of returning a plausible-looking
 * stub.
 */

import { toBytes } from './bytes.js';

export const CONFIG_ADDRESS_PORT = 0x0cf8;
export const CONFIG_DATA_PORT = 0x0cfc;
export const CONFIG_ENABLE = 0x80000000;

export const CONFIG_SPACE_SIZE = 256;
export const EXTENDED_CONFIG_SIZE = 4096;

export const CAP_ID = Object.freeze({
  PM: 0x01,
  AGP: 0x02,
  VPD: 0x03,
  SLOT_ID: 0x04,
  MSI: 0x05,
  COMPACT_PCI_HOT_PLUG: 0x06,
  PCI_X: 0x07,
  HYPER_TRANSPORT: 0x08,
  VENDOR: 0x09,
  DEBUG_PORT: 0x0a,
  COMPACT_PCI_CENTRAL_RESOURCE: 0x0b,
  HOT_PLUG: 0x0c,
  BRIDGE_SUBSYSTEM_VENDOR_ID: 0x0d,
  AGP8X: 0x0e,
  SECURE_DEVICE: 0x0f,
  PCIE: 0x10,
  MSIX: 0x11,
  SATA_DATA_INDEX: 0x12,
  ADVANCED_FEATURES: 0x13,
  ENHANCED_ALLOCATION: 0x14,
  FLATTENING_PORTAL_BRIDGE: 0x15,
});

export const EXT_CAP_ID = Object.freeze({
  AER: 0x0001,
  VIRTUAL_CHANNEL: 0x0002,
  DEVICE_SERIAL_NUMBER: 0x0003,
  POWER_BUDGET: 0x0004,
  ACS: 0x000d,
  ARI: 0x000e,
  ATS: 0x000f,
  SR_IOV: 0x0010,
  MR_IOV: 0x0011,
  MULTICAST: 0x0012,
  PRI: 0x0013,
  RESIZABLE_BAR: 0x0015,
  DPA: 0x0016,
  TPH: 0x0017,
  LTR: 0x0018,
  SECONDARY_PCI_EXPRESS: 0x0019,
  PROTOCOL_MULTIPLEXING: 0x001a,
  PROCESS_ADDRESS_SPACE_ID: 0x001b,
  LN_REQUESTER: 0x001c,
  DOWNSTREAM_PORT_CONTAINMENT: 0x001d,
  L1_PM_SUBSTATES: 0x001e,
  PASID: 0x001f,
  DPC: 0x0029,
  DOE: 0x002a,
});

export const BAR_TYPE = Object.freeze({ MEMORY: 0, IO: 1 });
export const BAR_MEMORY_TYPE = Object.freeze({ BITS32: 0, BITS64: 2 });

export const PCI_CLASS = Object.freeze({
  MASS_STORAGE: 0x01,
  NETWORK: 0x02,
  DISPLAY: 0x03,
  MULTIMEDIA: 0x04,
  MEMORY: 0x05,
  BRIDGE: 0x06,
  SIMPLE_COMMUNICATION: 0x07,
  BASE_SYSTEM_PERIPHERAL: 0x08,
  INPUT_DEVICE: 0x09,
  DOCKING_STATION: 0x0a,
  PROCESSOR: 0x0b,
  SERIAL_BUS: 0x0c,
  WIRELESS: 0x0d,
  INTELLIGENT_IO: 0x0e,
  SATELLITE: 0x0f,
  ENCRYPTION: 0x10,
  SIGNAL_PROCESSING: 0x11,
  PROCESSING_ACCELERATOR: 0x12,
  NON_ESSENTIAL_INSTRUMENTATION: 0x13,
  COPROCESSOR: 0x40,
  UNCLASSIFIED: 0xff,
});

export const PCI_SUBCLASS = Object.freeze({
  NVME: 0x08,
  ETHERNET: 0x00,
  OTHER_NETWORK: 0x80,
});

const MSI_MULTIPLE_MESSAGE_CAPABLE = 0x000e;
const MSI_MULTIPLE_MESSAGE_ENABLE = 0x0070;
const MSI_ADDRESS_64 = 0x0080;
const MSI_PER_VECTOR_MASKING = 0x0100;
const MSI_ENABLE = 0x0001;

const MSIX_TABLE_SIZE = 0x07ff;
const MSIX_FUNCTION_MASK = 0x4000;
const MSIX_ENABLE = 0x8000;

/** @param {number} code PCIe link speed encoding @returns {number} GT/s */
function linkSpeedOf(code) {
  switch (code) {
    case 1: return 2.5;
    case 2: return 5;
    case 3: return 8;
    case 4: return 16;
    case 5: return 32;
    case 6: return 64;
    default: return 0;
  }
}

/** @param {number} value @param {number} max @param {string} what @returns {number} */
function uint(value, max, what) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > max) {
    throw new RangeError(`pci: ${what} out of range: ${value}`);
  }
  return number;
}

/** @param {Uint8Array} config @param {number} offset @param {number} length */
function checkRange(config, offset, length) {
  if (!Number.isInteger(offset) || offset < 0 || offset + length > config.length) {
    throw new RangeError(`pci: config access out of range: ${offset}+${length}`);
  }
}

/**
 * Encode a legacy PCI CONFIG_ADDRESS value for an access to one aligned
 * 32-bit config dword.
 *
 * @param {object} location
 * @param {number} [location.bus]
 * @param {number} [location.device]
 * @param {number} [location.function]
 * @param {number} [location.offset] byte offset, must be dword aligned
 * @param {boolean} [location.enable]
 * @returns {number}
 */
export function encodeConfigAddress(location = {}) {
  const bus = uint(location.bus == null ? 0 : location.bus, 0xff, 'bus');
  const device = uint(location.device == null ? 0 : location.device, 0x1f, 'device');
  const fn = uint(location.function == null ? 0 : location.function, 0x07, 'function');
  const offset = uint(location.offset == null ? 0 : location.offset, 0xff, 'offset');
  if ((offset & 3) !== 0) throw new RangeError(`pci: config offset must be dword aligned: ${offset}`);
  const enable = location.enable === false ? 0 : CONFIG_ENABLE;
  return (enable | (bus << 16) | (device << 11) | (fn << 8) | offset) >>> 0;
}

/**
 * Decode a legacy CONFIG_ADDRESS value.
 * @param {number} word
 * @returns {{enabled: boolean, bus: number, device: number, function: number, offset: number}}
 */
export function decodeConfigAddress(word) {
  const value = Number(word) >>> 0;
  return {
    enabled: (value & CONFIG_ENABLE) !== 0,
    bus: (value >>> 16) & 0xff,
    device: (value >>> 11) & 0x1f,
    function: (value >>> 8) & 0x07,
    offset: value & 0xfc,
  };
}

/**
 * Compute a byte address inside an ECAM/MMCONFIG window.
 *
 * @param {number|bigint} base physical base of the ECAM window
 * @param {object} location
 * @param {number} [location.bus]
 * @param {number} [location.device]
 * @param {number} [location.function]
 * @param {number} [location.offset]
 * @returns {bigint}
 */
export function ecamAddress(base, location = {}) {
  const bus = uint(location.bus == null ? 0 : location.bus, 0xff, 'bus');
  const device = uint(location.device == null ? 0 : location.device, 0x1f, 'device');
  const fn = uint(location.function == null ? 0 : location.function, 0x07, 'function');
  const offset = uint(location.offset == null ? 0 : location.offset, 0xfff, 'offset');
  const index = (bus << 20) | (device << 15) | (fn << 12) | offset;
  return BigInt(base) + BigInt(index);
}

/** @param {any} config @param {number} offset @returns {number} */
export function readConfig8(config, offset) {
  const data = toBytes(config);
  checkRange(data, offset, 1);
  return data[offset];
}

/** @param {any} config @param {number} offset @returns {number} */
export function readConfig16(config, offset) {
  const data = toBytes(config);
  checkRange(data, offset, 2);
  return data[offset] | (data[offset + 1] << 8);
}

/** @param {any} config @param {number} offset @returns {number} */
export function readConfig32(config, offset) {
  const data = toBytes(config);
  checkRange(data, offset, 4);
  return (data[offset] | (data[offset + 1] << 8) |
    (data[offset + 2] << 16) | (data[offset + 3] << 24)) >>> 0;
}

/** @param {Uint8Array} config @param {number} offset @param {number} value */
export function writeConfig8(config, offset, value) {
  checkRange(config, offset, 1);
  config[offset] = uint(value, 0xff, 'config byte');
}

/** @param {Uint8Array} config @param {number} offset @param {number} value */
export function writeConfig16(config, offset, value) {
  checkRange(config, offset, 2);
  const v = uint(value, 0xffff, 'config word');
  config[offset] = v & 0xff;
  config[offset + 1] = (v >>> 8) & 0xff;
}

/** @param {Uint8Array} config @param {number} offset @param {number} value */
export function writeConfig32(config, offset, value) {
  checkRange(config, offset, 4);
  const v = Number(value) >>> 0;
  config[offset] = v & 0xff;
  config[offset + 1] = (v >>> 8) & 0xff;
  config[offset + 2] = (v >>> 16) & 0xff;
  config[offset + 3] = (v >>> 24) & 0xff;
}

/**
 * Read the standard identification header.
 * @param {any} config at least 64 bytes of config space
 * @returns {{vendorId:number, deviceId:number, command:number, status:number,
 *   revision:number, progIf:number, subclass:number, classCode:number,
 *   cacheLine:number, latency:number, headerType:number, bist:number,
 *   multiFunction:boolean}}
 */
export function parseHeader(config) {
  const command = readConfig16(config, 0x04);
  const status = readConfig16(config, 0x06);
  const classWord = readConfig32(config, 0x08);
  const type = readConfig8(config, 0x0e);
  return {
    vendorId: readConfig16(config, 0x00),
    deviceId: readConfig16(config, 0x02),
    command,
    status,
    revision: classWord & 0xff,
    progIf: (classWord >>> 8) & 0xff,
    subclass: (classWord >>> 16) & 0xff,
    classCode: (classWord >>> 24) & 0xff,
    cacheLine: readConfig8(config, 0x0c),
    latency: readConfig8(config, 0x0d),
    headerType: type & 0x7f,
    multiFunction: (type & 0x80) !== 0,
    bist: readConfig8(config, 0x0f),
  };
}

/**
 * Walk the capability linked list. The list is only present when status bit 4
 * is set. A zero link terminates the list; an out-of-range or looping link is
 * an error.
 *
 * @param {any} config
 * @returns {Array<{id:number, offset:number, next:number}>}
 */
export function parseCapabilities(config) {
  const data = toBytes(config);
  const status = readConfig16(data, 0x06);
  if ((status & 0x0010) === 0) return [];
  let offset = readConfig8(data, 0x34) & 0xfc;
  const seen = new Set();
  const out = [];
  while (offset !== 0) {
    if (offset < 0x40 || offset + 2 > data.length) {
      throw new RangeError(`pci: capability offset out of range: ${offset}`);
    }
    if (seen.has(offset)) throw new Error(`pci: capability list loops at ${offset}`);
    seen.add(offset);
    const id = readConfig8(data, offset);
    const next = readConfig8(data, offset + 1) & 0xfc;
    out.push({ id, offset, next });
    offset = next;
  }
  return out;
}

/**
 * @param {any} config
 * @param {number} capId
 * @returns {number} capability offset or -1
 */
export function findCapability(config, capId) {
  const id = uint(capId, 0xff, 'capability id');
  for (const cap of parseCapabilities(config)) {
    if (cap.id === id) return cap.offset;
  }
  return -1;
}

/**
 * Walk the PCIe extended capability list starting at 0x100.
 * @param {any} config at least 4096 bytes
 * @returns {Array<{id:number, version:number, offset:number, next:number}>}
 */
export function parseExtendedCapabilities(config) {
  const data = toBytes(config);
  if (data.length < 0x104) return [];
  let offset = 0x100;
  const seen = new Set();
  const out = [];
  while (offset !== 0 && offset !== 0xfff) {
    if (offset < 0x100 || offset + 4 > data.length) {
      throw new RangeError(`pci: extended capability offset out of range: ${offset}`);
    }
    if (seen.has(offset)) throw new Error(`pci: extended capability list loops at ${offset}`);
    seen.add(offset);
    const header = readConfig32(data, offset);
    const id = header & 0xffff;
    const version = (header >>> 16) & 0xf;
    const next = (header >>> 20) & 0xffc;
    out.push({ id, version, offset, next });
    offset = next;
  }
  return out;
}

/**
 * Decode a Base Address Register without probing it. For a 64-bit BAR the
 * returned `base` combines the low and high dwords; `highIndex` is `index + 1`.
 *
 * @param {any} config
 * @param {number} index zero-based BAR index (0..5)
 * @returns {{index:number, raw:number, empty:boolean, type:string, memory:boolean,
 *   is64:boolean, prefetchable:boolean, base:bigint, highIndex:number|null}}
 */
export function parseBar(config, index) {
  const bar = uint(index, 5, 'BAR index');
  const offset = 0x10 + bar * 4;
  const raw = readConfig32(config, offset);
  if (raw === 0) {
    return {
      index: bar, raw, empty: true, type: 'none', memory: false,
      is64: false, prefetchable: false, base: 0n, highIndex: null,
    };
  }
  if ((raw & 1) !== 0) {
    return {
      index: bar, raw, empty: false, type: 'io', memory: false,
      is64: false, prefetchable: false,
      base: BigInt((raw & 0xfffffffc) >>> 0), highIndex: null,
    };
  }
  const memoryType = (raw >>> 1) & 0x3;
  if (memoryType === 1) throw new Error(`pci: reserved BAR memory type at index ${bar}`);
  const is64 = memoryType === 2;
  let base = BigInt((raw & 0xfffffff0) >>> 0);
  let highIndex = null;
  if (is64) {
    if (bar === 5) throw new Error('pci: 64-bit BAR cannot occupy the last slot');
    highIndex = bar + 1;
    base |= BigInt(readConfig32(config, 0x10 + highIndex * 4)) << 32n;
  }
  return {
    index: bar, raw, empty: false, type: 'memory', memory: true,
    is64, prefetchable: (raw & 0x8) !== 0, base, highIndex,
  };
}

/**
 * Decode the all-ones probe value written back by a BAR sizing routine.
 * @param {number|bigint} mask
 * @param {{is64?:boolean, memory?:boolean}} [options]
 * @returns {bigint} size in bytes, or 0n for an unimplemented/non-probed BAR
 */
export function barSizeFromMask(mask, options = {}) {
  const value = typeof mask === 'bigint' ? mask : BigInt(Number(mask) >>> 0);
  const memory = options.memory !== false;
  const wide = memory && (options.is64 == null ? value > 0xffffffffn : options.is64);
  const modulus = 1n << (wide ? 64n : 32n);
  const alignMask = memory ? (wide ? 0xfffffffffffffff0n : 0xfffffff0n) : 0xfffffffcn;
  const masked = value & (modulus - 1n) & alignMask;
  if (masked === 0n) return 0n;
  return (modulus - masked) & alignMask;
}

/**
 * Decode an MSI capability.
 * @param {any} config
 * @param {number} offset
 * @returns {object}
 */
export function parseMsiCap(config, offset) {
  const data = toBytes(config);
  checkRange(data, offset, 10);
  if (readConfig8(data, offset) !== CAP_ID.MSI) {
    throw new Error(`pci: not an MSI capability at ${offset}`);
  }
  const control = readConfig16(data, offset + 2);
  const address64 = (control & MSI_ADDRESS_64) !== 0;
  const perVectorMasking = (control & MSI_PER_VECTOR_MASKING) !== 0;
  const low = readConfig32(data, offset + 4);
  const high = address64 ? readConfig32(data, offset + 8) : 0;
  const dataOffset = offset + (address64 ? 12 : 8);
  checkRange(data, dataOffset, 2);
  const messageData = readConfig16(data, dataOffset);
  let mask = 0;
  let pending = 0;
  if (perVectorMasking) {
    checkRange(data, dataOffset + 2, 8);
    mask = readConfig32(data, dataOffset + 2);
    pending = readConfig32(data, dataOffset + 6);
  }
  const multipleMessageCapable = (control & MSI_MULTIPLE_MESSAGE_CAPABLE) >>> 1;
  const multipleMessageEnable = (control & MSI_MULTIPLE_MESSAGE_ENABLE) >>> 4;
  return {
    offset,
    enabled: (control & MSI_ENABLE) !== 0,
    control,
    multipleMessageCapable,
    multipleMessageEnable,
    vectorCount: 1 << multipleMessageCapable,
    enabledVectorCount: 1 << multipleMessageEnable,
    address64,
    perVectorMasking,
    messageAddress: (BigInt(high) << 32n) | BigInt(low),
    messageData,
    mask,
    pending,
  };
}

/**
 * Decode an MSI-X capability. The table and PBA offsets are byte offsets into
 * the BAR selected by the BIR field.
 * @param {any} config
 * @param {number} offset
 * @returns {object}
 */
export function parseMsixCap(config, offset) {
  const data = toBytes(config);
  checkRange(data, offset, 12);
  if (readConfig8(data, offset) !== CAP_ID.MSIX) {
    throw new Error(`pci: not an MSI-X capability at ${offset}`);
  }
  const control = readConfig16(data, offset + 2);
  const table = readConfig32(data, offset + 4);
  const pba = readConfig32(data, offset + 8);
  return {
    offset,
    control,
    tableSize: (control & MSIX_TABLE_SIZE) + 1,
    functionMask: (control & MSIX_FUNCTION_MASK) !== 0,
    enabled: (control & MSIX_ENABLE) !== 0,
    tableOffset: (table + 0) & 0xfffffff8,
    tableBar: table & 0x7,
    pbaOffset: (pba + 0) & 0xfffffff8,
    pbaBar: pba & 0x7,
  };
}

/**
 * Decode a PCI Express capability. Link speed is reported in GT/s (not the raw
 * encoding) and the link width is the negotiated width from the link status.
 * @param {any} config
 * @param {number} offset
 * @returns {object}
 */
export function parsePcieCap(config, offset) {
  const data = toBytes(config);
  checkRange(data, offset, 0x28);
  if (readConfig8(data, offset) !== CAP_ID.PCIE) {
    throw new Error(`pci: not a PCIe capability at ${offset}`);
  }
  const cap = readConfig16(data, offset + 2);
  const deviceCap = readConfig32(data, offset + 4);
  const deviceControl = readConfig16(data, offset + 8);
  const deviceStatus = readConfig16(data, offset + 10);
  const linkCap = readConfig32(data, offset + 12);
  const linkControl = readConfig16(data, offset + 16);
  const linkStatus = readConfig16(data, offset + 18);
  const maxSpeed = linkSpeedOf(linkCap & 0xf);
  const currentSpeed = linkSpeedOf(linkStatus & 0xf);
  return {
    offset,
    version: cap & 0xf,
    deviceType: (cap >>> 4) & 0xf,
    slotImplemented: ((cap >>> 8) & 1) !== 0,
    interruptMessageNumber: (cap >>> 9) & 0x1f,
    deviceCapabilities: deviceCap,
    deviceControl,
    deviceStatus,
    linkCapabilities: linkCap,
    linkControl,
    linkStatus,
    maxLinkSpeed: maxSpeed,
    maxLinkWidth: (linkCap >>> 4) & 0x3f,
    currentLinkSpeed: currentSpeed,
    currentLinkWidth: (linkStatus >>> 4) & 0x3f,
    linkTraining: ((linkStatus >>> 11) & 1) !== 0,
  };
}

/**
 * MSI message address for a given local APIC destination.
 * @param {number} [destinationApicId]
 * @returns {number}
 */
export function msiMessageAddress(destinationApicId = 0) {
  const apic = uint(destinationApicId, 0xff, 'APIC id');
  return (0xfee00000 | (apic << 12)) >>> 0;
}

/**
 * MSI message data word.
 * @param {object} options
 * @param {number} options.vector
 * @param {number} [options.deliveryMode]
 * @param {boolean} [options.level]
 * @param {boolean} [options.assert]
 * @returns {number}
 */
export function msiMessageData(options = {}) {
  const vector = uint(options.vector == null ? 0 : options.vector, 0xff, 'MSI vector');
  const delivery = uint(options.deliveryMode == null ? 0 : options.deliveryMode, 0x7, 'delivery mode');
  const level = options.level ? 1 : 0;
  const trigger = options.assert ? 1 : 0;
  return (vector | (delivery << 8) | (level << 14) | (trigger << 15)) & 0xffff;
}

/**
 * Enable or disable MSI/MSI-X in a mutable config buffer.
 * @param {Uint8Array} config
 * @param {number} offset MSI or MSI-X capability offset
 * @param {boolean} enabled
 */
export function setMsiEnabled(config, offset, enabled) {
  const id = readConfig8(config, offset);
  if (id !== CAP_ID.MSI && id !== CAP_ID.MSIX) {
    throw new Error(`pci: not an MSI/MSI-X capability at ${offset}`);
  }
  const control = readConfig16(config, offset + 2);
  const bit = id === CAP_ID.MSI ? MSI_ENABLE : MSIX_ENABLE;
  writeConfig16(config, offset + 2, enabled ? (control | bit) : (control & ~bit));
}

/**
 * Return the PCIe device serial number string when a DSN extended capability
 * is present.
 * @param {any} config
 * @returns {string|null}
 */
export function readDeviceSerialNumber(config) {
  const data = toBytes(config);
  for (const cap of parseExtendedCapabilities(data)) {
    if (cap.id !== EXT_CAP_ID.DEVICE_SERIAL_NUMBER) continue;
    checkRange(data, cap.offset + 4, 8);
    let value = 0n;
    for (let i = 7; i >= 0; i--) value = (value << 8n) | BigInt(data[cap.offset + 4 + i]);
    return value.toString(16).padStart(16, '0');
  }
  return null;
}
