/**
 * Pure-JS NVMe (NVM Express) command and structure codecs.
 *
 * This is a specification codec, not a controller driver. It knows how to
 * build the 64-byte submission queue entry, decode the 16-byte completion,
 * walk PRP lists, encode the controller/namespace register fields and parse
 * the Identify and SMART/Health log structures. A transport only has to supply
 * queue memory and doorbell access.
 *
 * All multi-byte fields are little-endian. Addresses are 64-bit and are
 * accepted as `number` or `bigint`; they are always returned as `bigint` so a
 * 32-bit JavaScript build cannot truncate them.
 */

import { toBytes } from './bytes.js';

export const REG = Object.freeze({
  CAP: 0x00,
  VS: 0x08,
  INTMS: 0x0c,
  INTMC: 0x10,
  CC: 0x14,
  CSTS: 0x1c,
  NSSR: 0x20,
  AQA: 0x24,
  ASQ: 0x28,
  ACQ: 0x30,
  CMBLOC: 0x38,
  CMBSZ: 0x3c,
  BPINFO: 0x40,
  BPRSEL: 0x44,
  BPMBL: 0x48,
  CMBMSC: 0x50,
  CMBSTS: 0x58,
  PMRCAP: 0x60,
  PMRCTL: 0x64,
  PMRSTS: 0x68,
  PMREBS: 0x6c,
  PMRSWTP: 0x70,
  PMRMSCL: 0x74,
  PMRMSCU: 0x78,
});

export const DOORBELL_BASE = 0x1000;
export const ADMIN_QUEUE_ID = 0;
export const COMMAND_SIZE = 64;
export const COMPLETION_SIZE = 16;
export const IDENTIFY_SIZE = 4096;
export const PAGE_SIZE_MIN = 4096;

export const ADMIN_OPC = Object.freeze({
  DELETE_SQ: 0x00,
  CREATE_SQ: 0x01,
  GET_LOG_PAGE: 0x02,
  DELETE_CQ: 0x04,
  CREATE_CQ: 0x05,
  IDENTIFY: 0x06,
  ABORT: 0x08,
  SET_FEATURES: 0x09,
  GET_FEATURES: 0x0a,
  ASYNC_EVENT_REQUEST: 0x0c,
  NAMESPACE_MANAGEMENT: 0x0d,
  FIRMWARE_COMMIT: 0x10,
  FIRMWARE_DOWNLOAD: 0x11,
  DEVICE_SELF_TEST: 0x14,
  NAMESPACE_ATTACHMENT: 0x15,
  KEEP_ALIVE: 0x18,
  DIRECTIVE_SEND: 0x19,
  DIRECTIVE_RECEIVE: 0x1a,
  VIRTUALIZATION_MANAGEMENT: 0x1c,
  NVME_MI_SEND: 0x1d,
  NVME_MI_RECEIVE: 0x1e,
  CAPACITY_MANAGEMENT: 0x1f,
  LOCKDOWN: 0x20,
});

export const NVM_OPC = Object.freeze({
  FLUSH: 0x00,
  WRITE: 0x01,
  READ: 0x02,
  WRITE_UNCORRECTABLE: 0x04,
  COMPARE: 0x05,
  WRITE_ZEROES: 0x08,
  DATASET_MANAGEMENT: 0x09,
  VERIFY: 0x0c,
  RESERVATION_REGISTER: 0x0d,
  RESERVATION_REPORT: 0x0e,
  RESERVATION_ACQUIRE: 0x11,
  RESERVATION_RELEASE: 0x15,
  COPY: 0x19,
});

export const CNS = Object.freeze({
  NAMESPACE: 0x00,
  CONTROLLER: 0x01,
  ACTIVE_NAMESPACE_LIST: 0x02,
  NAMESPACE_DESCRIPTOR_LIST: 0x03,
  NAMESPACE_LIST: 0x04,
  IO_COMMAND_SET: 0x05,
  CONTROLLER_LIST: 0x06,
});

export const LOG_PAGE = Object.freeze({
  ERROR: 0x01,
  SMART_HEALTH: 0x02,
  FIRMWARE_SLOT: 0x03,
  CHANGED_NAMESPACE: 0x04,
  COMMAND_EFFECTS: 0x05,
  DEVICE_SELF_TEST: 0x06,
  TELEMETRY_HOST: 0x07,
  TELEMETRY_CTRL: 0x08,
  ENDURANCE_GROUP: 0x09,
  PREDICTABLE_LATENCY: 0x0a,
  SANITIZE_STATUS: 0x81,
});

export const FEATURE = Object.freeze({
  ARBITRATION: 0x01,
  POWER_MANAGEMENT: 0x02,
  LBA_RANGE_TYPE: 0x03,
  TEMPERATURE_THRESHOLD: 0x04,
  ERROR_RECOVERY: 0x05,
  VOLATILE_WRITE_CACHE: 0x06,
  NUMBER_OF_QUEUES: 0x07,
  INTERRUPT_COALESCING: 0x08,
  INTERRUPT_VECTOR_CONFIG: 0x09,
  WRITE_ATOMICITY: 0x0a,
  ASYNC_EVENT_CONFIG: 0x0b,
  AUTONOMOUS_POWER_STATE_TRANSITION: 0x0c,
  HOST_MEMORY_BUFFER: 0x0d,
  TIMESTAMP: 0x0e,
  KEEP_ALIVE_TIMER: 0x0f,
  HOST_CONTROLLED_THERMAL_MANAGEMENT: 0x10,
  NON_OPERATIONAL_POWER_STATE_CONFIG: 0x11,
  READ_RECOVERY_LEVEL_CONFIG: 0x12,
  PREDICTABLE_LATENCY_MODE_CONFIG: 0x13,
  PREDICTABLE_LATENCY_MODE_WINDOW: 0x14,
  LBA_STATUS_INFORMATION_ATTRIBUTES: 0x15,
  HOST_BEHAVIOR_SUPPORT: 0x16,
  SANITIZE_CONFIG: 0x17,
  ENDURANCE_GROUP_EVENT_CONFIG: 0x18,
});

export const STATUS_TYPE = Object.freeze({
  GENERIC: 0x0,
  COMMAND_SPECIFIC: 0x1,
  MEDIA: 0x2,
  PATH: 0x3,
  VENDOR: 0x7,
});

export const STATUS_CODE = Object.freeze({
  SUCCESS: 0x00,
  INVALID_OPCODE: 0x01,
  INVALID_FIELD: 0x02,
  COMMAND_ID_CONFLICT: 0x03,
  DATA_TRANSFER_ERROR: 0x04,
  ABORTED_POWER_LOSS: 0x05,
  INTERNAL_ERROR: 0x06,
  ABORT_REQUESTED: 0x07,
  ABORTED_SQ_DELETION: 0x08,
  ABORTED_FAILED_FUSED: 0x09,
  ABORTED_MISSING_FUSED: 0x0a,
  INVALID_NAMESPACE: 0x0b,
  COMMAND_SEQUENCE_ERROR: 0x0c,
  INVALID_SGL_SEGMENT: 0x0d,
  INVALID_NUMBER_OF_SGL_DESCRIPTORS: 0x0e,
  DATA_SGL_LENGTH_ERROR: 0x0f,
  METADATA_SGL_LENGTH_ERROR: 0x10,
  SGL_DESCRIPTOR_TYPE_ERROR: 0x11,
  INVALID_USE_OF_CONTROLLER_MEMORY_BUFFER: 0x12,
  PRP_OFFSET_ERROR: 0x13,
  NAMESPACE_IS_PROTECTED: 0x14,
  INVALID_QUEUE_DELETION: 0x15,
  FEATURE_NOT_SAVEABLE: 0x16,
  FEATURE_NOT_CHANGEABLE: 0x17,
  FEATURE_NOT_NAMESPACE_SPECIFIC: 0x18,
  FIRMWARE_ACTIVATION_REQUIRES_RESET: 0x19,
  FIRMWARE_ACTIVATION_REQUIRES_MAX_TIME: 0x1a,
  FIRMWARE_ACTIVATION_PROHIBITED: 0x1b,
  OVERLAPPING_RANGE: 0x1c,
  NAMESPACE_INSUFFICIENT_CAPACITY: 0x1d,
  NAMESPACE_IDENTIFIER_UNAVAILABLE: 0x1e,
  NAMESPACE_ALREADY_ATTACHED: 0x1f,
  NAMESPACE_IS_PRIVATE: 0x20,
  NAMESPACE_NOT_ATTACHED: 0x21,
  THIN_PROVISIONING_NOT_SUPPORTED: 0x22,
  CONTROLLER_LIST_INVALID: 0x23,
  DEVICE_SELF_TEST_IN_PROGRESS: 0x24,
  BOOT_PARTITION_WRITE_PROHIBITED: 0x25,
  INVALID_CONTROLLER_IDENTIFIER: 0x26,
  INVALID_SECONDARY_CONTROLLER_STATE: 0x27,
  NAMESPACE_IS_READ_ONLY: 0x28,
  ZONE_BOUNDARY_ERROR: 0x29,
  ZONE_IS_FULL: 0x2a,
  ZONE_IS_READ_ONLY: 0x2b,
  ZONE_IS_OFFLINE: 0x2c,
  ZONE_INVALID_WRITE: 0x2d,
  ZONE_TOO_MANY_OPEN: 0x2e,
  ZONE_TOO_MANY_ZONES: 0x2f,
});

export const DSM_ATTRIBUTE = Object.freeze({
  INTEGRITY: 0x1,
  INCOMPRESSIBLE: 0x2,
  DEALLOCATE: 0x4,
});

export const CC = Object.freeze({
  ENABLE: 0x00000001,
  CSS_MASK: 0x00000070,
  CSS_SHIFT: 4,
  MPS_MASK: 0x00000780,
  MPS_SHIFT: 7,
  AMS_MASK: 0x00003800,
  AMS_SHIFT: 11,
  SHN_MASK: 0x0000c000,
  SHN_SHIFT: 14,
  IOSQES_MASK: 0x000f0000,
  IOSQES_SHIFT: 16,
  IOCQES_MASK: 0x00f00000,
  IOCQES_SHIFT: 20,
});

export const CSTS = Object.freeze({
  READY: 0x00000001,
  CONTROLLER_FATAL: 0x00000002,
  SHUTDOWN_STATUS_MASK: 0x0000000c,
  SHUTDOWN_STATUS_SHIFT: 2,
  NSSRO: 0x00000010,
  PROCESSING_PAUSED: 0x00000020,
  SHUTDOWN_TYPE_MASK: 0x000000c0,
  SHUTDOWN_TYPE_SHIFT: 6,
});

/** @param {number} value @param {number} max @param {string} what @returns {number} */
function uint(value, max, what) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > max) {
    throw new RangeError(`nvme: ${what} out of range: ${value}`);
  }
  return number;
}

/** @param {any} value @param {number} offset @param {number} length */
function checkRange(data, offset, length) {
  if (!Number.isInteger(offset) || offset < 0 || offset + length > data.length) {
    throw new RangeError(`nvme: structure access out of range: ${offset}+${length}`);
  }
}

/** @param {any} data @returns {Uint8Array} */
function bytes(data) {
  return toBytes(data);
}

/** @param {any} value @returns {bigint} */
function u64(value) {
  if (typeof value === 'bigint') {
    if (value < 0n || value > 0xffffffffffffffffn) {
      throw new RangeError(`nvme: 64-bit value out of range: ${value}`);
    }
    return value;
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new RangeError(`nvme: 64-bit value out of range: ${value}`);
  }
  return BigInt(number);
}

/** @param {Uint8Array} data @param {number} offset @returns {bigint} */
export function readUint64LE(data, offset) {
  checkRange(data, offset, 8);
  let value = 0n;
  for (let i = 7; i >= 0; i--) value = (value << 8n) | BigInt(data[offset + i]);
  return value;
}

/** @param {Uint8Array} data @param {number} offset @param {number|bigint} value */
export function writeUint64LE(data, offset, value) {
  checkRange(data, offset, 8);
  let remaining = u64(value);
  for (let i = 0; i < 8; i++) {
    data[offset + i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
}

/** @param {Uint8Array} data @param {number} offset @returns {number} */
export function readUint32LE(data, offset) {
  checkRange(data, offset, 4);
  return (data[offset] | (data[offset + 1] << 8) |
    (data[offset + 2] << 16) | (data[offset + 3] << 24)) >>> 0;
}

/** @param {Uint8Array} data @param {number} offset @param {number} value */
export function writeUint32LE(data, offset, value) {
  checkRange(data, offset, 4);
  const v = Number(value) >>> 0;
  data[offset] = v & 0xff;
  data[offset + 1] = (v >>> 8) & 0xff;
  data[offset + 2] = (v >>> 16) & 0xff;
  data[offset + 3] = (v >>> 24) & 0xff;
}

/** @param {Uint8Array} data @param {number} offset @returns {number} */
export function readUint16LE(data, offset) {
  checkRange(data, offset, 2);
  return data[offset] | (data[offset + 1] << 8);
}

/** @param {Uint8Array} data @param {number} offset @param {number} value */
export function writeUint16LE(data, offset, value) {
  checkRange(data, offset, 2);
  const v = uint(value, 0xffff, '16-bit value');
  data[offset] = v & 0xff;
  data[offset + 1] = (v >>> 8) & 0xff;
}

/** @param {bigint|number} value @returns {object} parsed CAP register */
export function parseCapabilities(value) {
  const cap = u64(value);
  const bits = (shift, mask) => Number((cap >> BigInt(shift)) & BigInt(mask));
  return {
    maxQueueEntries: bits(0, 0xffff) + 1,
    contiguousQueuesRequired: bits(16, 1) !== 0,
    timeout: bits(24, 0xff),
    doorbellStride: bits(32, 0xf),
    nssrs: bits(36, 1) !== 0,
    commandSets: bits(37, 0xff),
    bootPartitionSupport: bits(45, 1) !== 0,
    cmbSupported: bits(57, 1) !== 0,
    memoryPageSizeMin: 2 ** (12 + bits(48, 0xf)),
    memoryPageSizeMax: 2 ** (12 + bits(52, 0xf)),
  };
}

/** @param {object} [fields] @returns {number} CC register value */
export function encodeCc(fields = {}) {
  const css = uint(fields.css == null ? 0 : fields.css, 0x7, 'CC.CSS');
  const mps = uint(fields.mps == null ? 0 : fields.mps, 0xf, 'CC.MPS');
  const ams = uint(fields.ams == null ? 0 : fields.ams, 0x7, 'CC.AMS');
  const shn = uint(fields.shn == null ? 0 : fields.shn, 0x3, 'CC.SHN');
  const iosqes = uint(fields.iosqes == null ? 6 : fields.iosqes, 0xf, 'CC.IOSQES');
  const iocqes = uint(fields.iocqes == null ? 4 : fields.iocqes, 0xf, 'CC.IOCQES');
  return ((fields.enabled ? CC.ENABLE : 0) |
    (css << CC.CSS_SHIFT) | (mps << CC.MPS_SHIFT) | (ams << CC.AMS_SHIFT) |
    (shn << CC.SHN_SHIFT) | (iosqes << CC.IOSQES_SHIFT) |
    (iocqes << CC.IOCQES_SHIFT)) >>> 0;
}

/** @param {number} value @returns {object} */
export function parseCc(value) {
  const v = Number(value) >>> 0;
  return {
    enabled: (v & CC.ENABLE) !== 0,
    css: (v & CC.CSS_MASK) >>> CC.CSS_SHIFT,
    mps: (v & CC.MPS_MASK) >>> CC.MPS_SHIFT,
    ams: (v & CC.AMS_MASK) >>> CC.AMS_SHIFT,
    shn: (v & CC.SHN_MASK) >>> CC.SHN_SHIFT,
    iosqes: (v & CC.IOSQES_MASK) >>> CC.IOSQES_SHIFT,
    iocqes: (v & CC.IOCQES_MASK) >>> CC.IOCQES_SHIFT,
  };
}

/** @param {number} value @returns {object} */
export function parseCsts(value) {
  const v = Number(value) >>> 0;
  return {
    ready: (v & CSTS.READY) !== 0,
    controllerFatal: (v & CSTS.CONTROLLER_FATAL) !== 0,
    shutdownStatus: (v & CSTS.SHUTDOWN_STATUS_MASK) >>> CSTS.SHUTDOWN_STATUS_SHIFT,
    nssro: (v & CSTS.NSSRO) !== 0,
    processingPaused: (v & CSTS.PROCESSING_PAUSED) !== 0,
    shutdownType: (v & CSTS.SHUTDOWN_TYPE_MASK) >>> CSTS.SHUTDOWN_TYPE_SHIFT,
  };
}

/** @param {object} [fields] @returns {number} AQA register value */
export function encodeAqa(fields = {}) {
  const asqs = uint(fields.asqs == null ? 0 : fields.asqs, 0xfff, 'AQA.ASQS');
  const acqs = uint(fields.acqs == null ? 0 : fields.acqs, 0xfff, 'AQA.ACQS');
  return (asqs | (acqs << 16)) >>> 0;
}

/** @param {number} value @returns {{asqs:number, acqs:number}} */
export function parseAqa(value) {
  const v = Number(value) >>> 0;
  return { asqs: v & 0xfff, acqs: (v >>> 16) & 0xfff };
}

/**
 * Doorbell byte offset inside BAR0.
 * @param {object} options
 * @param {number} options.queueId
 * @param {boolean} [options.completion]
 * @param {number} [options.stride] CAP.DSTRD
 * @returns {number}
 */
export function doorbellOffset(options = {}) {
  const qid = uint(options.queueId == null ? 0 : options.queueId, 0xffff, 'queue id');
  const stride = uint(options.stride == null ? 0 : options.stride, 0xf, 'doorbell stride');
  const index = (qid * 2) + (options.completion ? 1 : 0);
  return (DOORBELL_BASE + index * (4 << stride)) >>> 0;
}

/**
 * Encode a completion status word (the low 16 bits of CQE DWORD 3).
 * @param {object} [fields]
 * @returns {number}
 */
export function encodeStatus(fields = {}) {
  const code = uint(fields.statusCode == null ? 0 : fields.statusCode, 0xff, 'status code');
  const sct = uint(fields.statusType == null ? 0 : fields.statusType, 0x7, 'status type');
  const crd = uint(fields.crd == null ? 0 : fields.crd, 0x3, 'command retry delay');
  return ((fields.phase ? 1 : 0) | (code << 1) | (sct << 9) |
    (crd << 12) | (fields.more ? 0x4000 : 0) |
    (fields.dnr ? 0x8000 : 0)) & 0xffff;
}

/** @param {number} word @returns {object} */
export function parseStatus(word) {
  const value = Number(word) & 0xffff;
  return {
    phase: (value & 1) !== 0,
    statusCode: (value >>> 1) & 0xff,
    statusType: (value >>> 9) & 0x7,
    crd: (value >>> 12) & 0x3,
    more: (value & 0x4000) !== 0,
    dnr: (value & 0x8000) !== 0,
  };
}

/**
 * Encode a 64-byte submission queue entry.
 *
 * Command-specific dwords are passed as `cdw10`..`cdw15`. `prp1` and `prp2`
 * are commands' data pointers; `mptr` is the metadata pointer. Fused commands
 * use `fuse` 1 or 2.
 *
 * @param {object} command
 * @returns {Uint8Array}
 */
export function encodeCommand(command = {}) {
  const out = new Uint8Array(COMMAND_SIZE);
  const opcode = uint(command.opcode, 0xff, 'opcode');
  const fuse = uint(command.fuse == null ? 0 : command.fuse, 0x3, 'fuse');
  const psdt = uint(command.psdt == null ? 0 : command.psdt, 0x3, 'PSDT');
  const cid = uint(command.cid == null ? 0 : command.cid, 0xffff, 'command id');
  const nsid = uint(command.nsid == null ? 0 : command.nsid, 0xffffffff, 'namespace id');
  out[0] = opcode;
  out[1] = ((fuse << 0) | (psdt << 6)) & 0xff;
  out[2] = cid & 0xff;
  out[3] = (cid >>> 8) & 0xff;
  writeUint32LE(out, 4, nsid);
  for (let i = 0; i < 4; i++) {
    writeUint32LE(out, 8 + i * 4, command[`cdw${2 + i}`] == null ? 0 : command[`cdw${2 + i}`]);
  }
  writeUint64LE(out, 16, command.mptr == null ? 0 : command.mptr);
  writeUint64LE(out, 24, command.prp1 == null ? 0 : command.prp1);
  writeUint64LE(out, 32, command.prp2 == null ? 0 : command.prp2);
  for (let i = 0; i < 6; i++) {
    writeUint32LE(out, 40 + i * 4, command[`cdw${10 + i}`] == null ? 0 : command[`cdw${10 + i}`]);
  }
  return out;
}

/** @param {any} entry @returns {object} */
export function parseCommand(entry) {
  const data = bytes(entry);
  if (data.length !== COMMAND_SIZE) throw new RangeError('nvme: command must be 64 bytes');
  const cdw = [];
  for (let i = 0; i < 6; i++) cdw.push(readUint32LE(data, 40 + i * 4));
  return {
    opcode: data[0],
    fuse: data[1] & 0x3,
    psdt: (data[1] >>> 6) & 0x3,
    cid: readUint16LE(data, 2),
    nsid: readUint32LE(data, 4),
    cdw2: readUint32LE(data, 8),
    cdw3: readUint32LE(data, 12),
    mptr: readUint64LE(data, 16),
    prp1: readUint64LE(data, 24),
    prp2: readUint64LE(data, 32),
    cdw10: cdw[0],
    cdw11: cdw[1],
    cdw12: cdw[2],
    cdw13: cdw[3],
    cdw14: cdw[4],
    cdw15: cdw[5],
  };
}

/**
 * Encode a 16-byte completion queue entry.
 * @param {object} completion
 * @returns {Uint8Array}
 */
export function encodeCompletion(completion = {}) {
  const out = new Uint8Array(COMPLETION_SIZE);
  writeUint32LE(out, 0, completion.result == null ? 0 : completion.result);
  writeUint32LE(out, 4, completion.reserved == null ? 0 : completion.reserved);
  writeUint16LE(out, 8, completion.sqHead == null ? 0 : completion.sqHead);
  writeUint16LE(out, 10, completion.sqId == null ? 0 : completion.sqId);
  writeUint16LE(out, 12, completion.cid == null ? 0 : completion.cid);
  const status = completion.statusWord == null
    ? encodeStatus(completion.status || {})
    : uint(completion.statusWord, 0xffff, 'status word');
  writeUint16LE(out, 14, status);
  return out;
}

/** @param {any} entry @returns {object} */
export function parseCompletion(entry) {
  const data = bytes(entry);
  if (data.length !== COMPLETION_SIZE) throw new RangeError('nvme: completion must be 16 bytes');
  const statusWord = readUint16LE(data, 14);
  return {
    result: readUint32LE(data, 0),
    reserved: readUint32LE(data, 4),
    sqHead: readUint16LE(data, 8),
    sqId: readUint16LE(data, 10),
    cid: readUint16LE(data, 12),
    statusWord,
    status: parseStatus(statusWord),
  };
}

/**
 * Encode one 8-byte PRP entry. The low 12 bits may describe an offset inside
 * the first page; the remaining bits are the physical page address.
 * @param {number|bigint} address
 * @returns {Uint8Array}
 */
export function prpEntry(address) {
  const out = new Uint8Array(8);
  writeUint64LE(out, 0, address);
  return out;
}

/**
 * Encode a PRP list. A list entry is a page-aligned 64-bit address; it must be
 * page aligned (the low 12 bits are reserved in list entries).
 * @param {Array<number|bigint>} entries
 * @param {{pageSize?:number}} [options]
 * @returns {Uint8Array}
 */
export function encodePrpList(entries, options = {}) {
  const pageSize = options.pageSize == null ? PAGE_SIZE_MIN : uint(options.pageSize, 0x10000, 'page size');
  if ((pageSize & (pageSize - 1)) !== 0 || pageSize < PAGE_SIZE_MIN) {
    throw new RangeError(`nvme: invalid page size: ${pageSize}`);
  }
  const list = Array.from(entries || []);
  const out = new Uint8Array(list.length * 8);
  for (let i = 0; i < list.length; i++) {
    const address = u64(list[i]);
    if ((address & BigInt(pageSize - 1)) !== 0n) {
      throw new RangeError(`nvme: PRP list entry ${i} is not page aligned`);
    }
    writeUint64LE(out, i * 8, address);
  }
  return out;
}

/** @param {object} command @returns {Uint8Array} */
export function identifyCommand(command = {}) {
  const cns = uint(command.cns == null ? CNS.CONTROLLER : command.cns, 0xff, 'identify CNS');
  const cntid = uint(command.cntid == null ? 0 : command.cntid, 0xffff, 'identify CNTID');
  return encodeCommand({
    opcode: ADMIN_OPC.IDENTIFY,
    cid: command.cid,
    nsid: command.nsid == null ? 0 : command.nsid,
    prp1: command.prp1,
    prp2: command.prp2,
    cdw10: (cns | (cntid << 16)) >>> 0,
  });
}

/** @param {object} command @returns {Uint8Array} */
export function getLogPageCommand(command = {}) {
  const lid = uint(command.logPageId, 0xff, 'log page id');
  const lsp = uint(command.logPageSubtype == null ? 0 : command.logPageSubtype, 0xf, 'log page subtype');
  const numd = uint(command.numDwords == null ? 1 : command.numDwords, 0xffffffff, 'log page dword count');
  const offset = u64(command.offset == null ? 0 : command.offset);
  return encodeCommand({
    opcode: ADMIN_OPC.GET_LOG_PAGE,
    cid: command.cid,
    nsid: command.nsid == null ? 0 : command.nsid,
    prp1: command.prp1,
    prp2: command.prp2,
    cdw10: (lid | (lsp << 8) | ((numd & 0xffff) << 16)) >>> 0,
    cdw11: (numd >>> 16) >>> 0,
    cdw12: Number(offset & 0xffffffffn),
    cdw13: Number((offset >> 32n) & 0xffffffffn),
  });
}

/** @param {object} command @returns {Uint8Array} */
export function setFeaturesCommand(command = {}) {
  const fid = uint(command.featureId, 0xff, 'feature id');
  const value = command.value == null ? 0 : command.value;
  return encodeCommand({
    opcode: ADMIN_OPC.SET_FEATURES,
    cid: command.cid,
    nsid: command.nsid == null ? 0 : command.nsid,
    cdw10: (fid | (command.save ? 0x80000000 : 0)) >>> 0,
    cdw11: value,
    cdw12: command.cdw12,
    cdw13: command.cdw13,
    cdw14: command.cdw14,
    cdw15: command.cdw15,
  });
}

/** @param {object} command @returns {Uint8Array} */
export function getFeaturesCommand(command = {}) {
  const fid = uint(command.featureId, 0xff, 'feature id');
  return encodeCommand({
    opcode: ADMIN_OPC.GET_FEATURES,
    cid: command.cid,
    nsid: command.nsid == null ? 0 : command.nsid,
    cdw10: fid,
    cdw11: command.value,
  });
}

/** @param {object} command @returns {Uint8Array} */
export function createCompletionQueueCommand(command = {}) {
  const qid = uint(command.queueId, 0xffff, 'queue id');
  const size = uint(command.queueSize, 0xffff, 'queue size');
  if (size === 0) throw new RangeError('nvme: completion queue size is one-based');
  const vector = uint(command.interruptVector == null ? 0 : command.interruptVector, 0xffff, 'interrupt vector');
  return encodeCommand({
    opcode: ADMIN_OPC.CREATE_CQ,
    cid: command.cid,
    prp1: command.prp1,
    cdw10: ((size - 1) << 16 | qid) >>> 0,
    cdw11: ((vector << 16) | (command.interruptsEnabled ? 0x2 : 0) |
      (command.physicallyContiguous ? 0x1 : 0)) >>> 0,
  });
}

/** @param {object} command @returns {Uint8Array} */
export function createSubmissionQueueCommand(command = {}) {
  const qid = uint(command.queueId, 0xffff, 'queue id');
  const size = uint(command.queueSize, 0xffff, 'queue size');
  if (size === 0) throw new RangeError('nvme: submission queue size is one-based');
  const cqid = uint(command.completionQueueId, 0xffff, 'completion queue id');
  const priority = uint(command.priority == null ? 0 : command.priority, 0x3, 'queue priority');
  return encodeCommand({
    opcode: ADMIN_OPC.CREATE_SQ,
    cid: command.cid,
    prp1: command.prp1,
    cdw10: ((size - 1) << 16 | qid) >>> 0,
    cdw11: ((cqid << 16) | (priority << 1) |
      (command.physicallyContiguous ? 0x1 : 0)) >>> 0,
  });
}

/** @param {object} command @returns {Uint8Array} */
export function deleteQueueCommand(command = {}, completion = false) {
  const qid = uint(command.queueId, 0xffff, 'queue id');
  return encodeCommand({
    opcode: completion ? ADMIN_OPC.DELETE_CQ : ADMIN_OPC.DELETE_SQ,
    cid: command.cid,
    cdw10: qid,
  });
}

/** @param {object} command @returns {Uint8Array} */
export function abortCommand(command = {}) {
  const sqid = uint(command.sqId == null ? 0 : command.sqId, 0xffff, 'submission queue id');
  const cid = uint(command.commandId, 0xffff, 'command id');
  return encodeCommand({
    opcode: ADMIN_OPC.ABORT,
    cid: command.cid,
    cdw10: ((cid << 16) | sqid) >>> 0,
  });
}

/** @param {object} command @returns {Uint8Array} */
export function asyncEventRequestCommand(command = {}) {
  const logPage = uint(command.logPage == null ? 0 : command.logPage, 0xff, 'event log page');
  const vendor = uint(command.vendorSpecific == null ? 0 : command.vendorSpecific, 0xff, 'vendor event');
  return encodeCommand({
    opcode: ADMIN_OPC.ASYNC_EVENT_REQUEST,
    cid: command.cid,
    cdw10: 0xffffffff,
    cdw11: ((logPage & 0xff) | ((vendor & 0xff) << 8) |
      (command.smart ? 0x10000 : 0) | (command.notice ? 0x20000 : 0)) >>> 0,
  });
}

/** @param {object} command @returns {Uint8Array} */
export function firmwareDownloadCommand(command = {}) {
  const numd = uint(command.numDwords == null ? 0 : command.numDwords, 0x7fffffff, 'firmware dword count');
  const offset = uint(command.offset == null ? 0 : command.offset, 0x7fffffff, 'firmware offset');
  return encodeCommand({
    opcode: ADMIN_OPC.FIRMWARE_DOWNLOAD,
    cid: command.cid,
    prp1: command.prp1,
    prp2: command.prp2,
    cdw10: numd,
    cdw11: offset,
  });
}

/** @param {object} command @returns {Uint8Array} */
export function readCommand(command = {}) {
  return rwCommand(NVM_OPC.READ, command);
}

/** @param {object} command @returns {Uint8Array} */
export function writeCommand(command = {}) {
  return rwCommand(NVM_OPC.WRITE, command);
}

/** @param {number} opcode @param {object} command @returns {Uint8Array} */
function rwCommand(opcode, command) {
  const slba = u64(command.slba == null ? 0 : command.slba);
  const nlb = uint(command.nlb == null ? 0 : command.nlb, 0xffff, 'NLB');
  const control = ((command.fua ? 0x40000000 : 0) | (command.limitedRetry ? 0x80000000 : 0)) >>> 0;
  return encodeCommand({
    opcode,
    cid: command.cid,
    nsid: command.nsid == null ? 0 : command.nsid,
    mptr: command.mptr,
    prp1: command.prp1,
    prp2: command.prp2,
    cdw10: Number(slba & 0xffffffffn),
    cdw11: Number((slba >> 32n) & 0xffffffffn),
    cdw12: (nlb | control) >>> 0,
    cdw13: command.dsm == null ? 0 : command.dsm,
    cdw14: command.reftag == null ? 0 : command.reftag,
    cdw15: command.apptag == null ? 0 : command.apptag,
  });
}

/** @param {object} command @returns {Uint8Array} */
export function flushCommand(command = {}) {
  return encodeCommand({
    opcode: NVM_OPC.FLUSH,
    cid: command.cid,
    nsid: command.nsid == null ? 0 : command.nsid,
  });
}

/** @param {object} command @returns {Uint8Array} */
export function writeZeroesCommand(command = {}) {
  const slba = u64(command.slba == null ? 0 : command.slba);
  const nlb = uint(command.nlb == null ? 0 : command.nlb, 0xffff, 'NLB');
  return encodeCommand({
    opcode: NVM_OPC.WRITE_ZEROES,
    cid: command.cid,
    nsid: command.nsid == null ? 0 : command.nsid,
    prp1: command.prp1,
    prp2: command.prp2,
    cdw10: Number(slba & 0xffffffffn),
    cdw11: Number((slba >> 32n) & 0xffffffffn),
    cdw12: (nlb | (command.deallocate ? 0x02000000 : 0) |
      (command.limitedRetry ? 0x80000000 : 0)) >>> 0,
  });
}

/**
 * Dataset Management range descriptor (16 bytes).
 * @param {object} range
 * @returns {Uint8Array}
 */
export function datasetRangeDescriptor(range = {}) {
  const out = new Uint8Array(16);
  const slba = u64(range.slba == null ? 0 : range.slba);
  const nlb = uint(range.nlb == null ? 0 : range.nlb, 0xffffffff, 'range NLB');
  const cattr = uint(range.contextAttributes == null ? 0 : range.contextAttributes,
    0xffffffff, 'range context attributes');
  writeUint32LE(out, 0, cattr);
  writeUint32LE(out, 4, nlb);
  writeUint64LE(out, 8, slba);
  return out;
}

/**
 * Dataset Management command. `ranges` may be an array of descriptors or an
 * array of plain range objects.
 * @param {object} command
 * @returns {Uint8Array}
 */
export function datasetManagementCommand(command = {}) {
  const ranges = Array.from(command.ranges || []);
  if (ranges.length === 0 || ranges.length > 256) {
    throw new RangeError('nvme: dataset management needs 1..256 ranges');
  }
  let attributes = 0;
  if (command.integrity) attributes |= DSM_ATTRIBUTE.INTEGRITY;
  if (command.incompressible) attributes |= DSM_ATTRIBUTE.INCOMPRESSIBLE;
  if (command.deallocate) attributes |= DSM_ATTRIBUTE.DEALLOCATE;
  const data = new Uint8Array(ranges.length * 16);
  for (let i = 0; i < ranges.length; i++) {
    const descriptor = ranges[i] instanceof Uint8Array
      ? ranges[i] : datasetRangeDescriptor(ranges[i]);
    if (descriptor.length !== 16) throw new RangeError('nvme: DSM descriptor must be 16 bytes');
    data.set(descriptor, i * 16);
  }
  const commandEntry = encodeCommand({
    opcode: NVM_OPC.DATASET_MANAGEMENT,
    cid: command.cid,
    nsid: command.nsid == null ? 0 : command.nsid,
    prp1: command.prp1,
    prp2: command.prp2,
    cdw10: ranges.length - 1,
    cdw11: attributes,
  });
  return { command: commandEntry, data };
}

/** @param {Uint8Array} data @param {number} offset @param {number} length @returns {string} */
function ascii(data, offset, length) {
  checkRange(data, offset, length);
  let out = '';
  for (let i = 0; i < length; i++) {
    const byte = data[offset + i];
    if (byte === 0) break;
    out += String.fromCharCode(byte);
  }
  return out.replace(/ +$/, '');
}

/**
 * Parse an Identify Controller data structure (4096 bytes).
 * @param {any} input
 * @returns {object}
 */
export function parseIdentifyController(input) {
  const data = bytes(input);
  if (data.length < IDENTIFY_SIZE) {
    throw new RangeError(`nvme: identify controller needs ${IDENTIFY_SIZE} bytes`);
  }
  return {
    vid: readUint16LE(data, 0),
    ssvid: readUint16LE(data, 2),
    serialNumber: ascii(data, 4, 20),
    modelNumber: ascii(data, 24, 40),
    firmwareRevision: ascii(data, 64, 8),
    recommendedArbitrationBurst: data[72],
    ieeeOui: (data[73] | (data[74] << 8) | (data[75] << 16)) >>> 0,
    controllerMultiPathIo: data[76],
    maxDataTransferSize: data[77],
    controllerId: readUint16LE(data, 78),
    version: readUint32LE(data, 80),
    oacs: readUint16LE(data, 256),
    abortCommandLimit: data[258],
    asyncEventRequestLimit: data[259],
    firmwareSlotCount: data[260] & 0xf,
    logPageAttributes: data[261],
    errorLogPageEntries: data[262],
    numberPowerStates: (data[263] & 0x1f) + 1,
    sqEntrySize: 1 << (data[512] & 0xf),
    cqEntrySize: 1 << (data[513] & 0xf),
    maxCmd: readUint16LE(data, 514),
    namespaceCount: readUint32LE(data, 516),
    oncs: readUint16LE(data, 520),
    fuses: readUint16LE(data, 522),
    fna: data[524],
    volatileWriteCache: data[525],
    atomicWriteUnitNormal: readUint16LE(data, 526),
    atomicWriteUnitPowerFail: readUint16LE(data, 528),
    nvscc: data[530],
    namespaceWriteProtectionCapabilities: data[531],
    atomicCompareAndWriteUnit: readUint16LE(data, 532),
    sglSupport: readUint32LE(data, 536),
    subsystemNqn: ascii(data, 768, 256),
  };
}

/**
 * Parse an Identify Namespace data structure (4096 bytes).
 * @param {any} input
 * @returns {object}
 */
export function parseIdentifyNamespace(input) {
  const data = bytes(input);
  if (data.length < IDENTIFY_SIZE) {
    throw new RangeError(`nvme: identify namespace needs ${IDENTIFY_SIZE} bytes`);
  }
  const count = (data[25] & 0x3f) + 1;
  const lbaFormats = [];
  for (let i = 0; i < count; i++) {
    const raw = readUint32LE(data, 128 + i * 4);
    lbaFormats.push({
      metadataSize: raw & 0xffff,
      dataSize: 1 << ((raw >>> 16) & 0xff),
      relativePerformance: (raw >>> 24) & 0x3,
    });
  }
  let nguid = '';
  for (let i = 0; i < 16; i++) nguid += data[104 + i].toString(16).padStart(2, '0');
  let eui64 = '';
  for (let i = 7; i >= 0; i--) eui64 += data[120 + i].toString(16).padStart(2, '0');
  return {
    namespaceSize: readUint64LE(data, 0),
    namespaceCapacity: readUint64LE(data, 8),
    namespaceUtilization: readUint64LE(data, 16),
    namespaceFeatures: data[24],
    numberOfLbaFormats: count,
    formattedLbaSize: (data[26] & 0xf) | ((data[26] & 0x60) >> 1),
    metadataCapabilities: data[27],
    endToEndDataProtectionCapabilities: data[28],
    endToEndDataProtectionSettings: data[29],
    nmic: data[30],
    lbaFormats,
    nguid,
    eui64,
  };
}

/**
 * Parse the SMART/Health Information log page (512 bytes).
 * @param {any} input
 * @returns {object}
 */
export function parseSmartLog(input) {
  const data = bytes(input);
  if (data.length < 512) throw new RangeError('nvme: SMART log needs 512 bytes');
  return {
    criticalWarning: data[0],
    compositeTemperature: readUint16LE(data, 1),
    availableSpare: data[3],
    availableSpareThreshold: data[4],
    percentageUsed: data[5],
    enduranceGroupCriticalWarningSummary: data[6],
    temperatureSensors: Array.from({ length: 8 },
      (_, index) => readUint16LE(data, 200 + index * 2)),
    dataUnitsRead: readUint64LE(data, 32),
    dataUnitsWritten: readUint64LE(data, 48),
    hostReadCommands: readUint64LE(data, 64),
    hostWriteCommands: readUint64LE(data, 80),
    controllerBusyTime: readUint64LE(data, 96),
    powerCycles: readUint64LE(data, 112),
    powerOnHours: readUint64LE(data, 128),
    unsafeShutdowns: readUint64LE(data, 144),
    mediaErrors: readUint64LE(data, 160),
    errorLogEntries: readUint64LE(data, 176),
    warningTemperatureTime: readUint32LE(data, 192),
    criticalTemperatureTime: readUint32LE(data, 196),
    thermalManagementTemperature1TransitionCount: readUint32LE(data, 216),
    thermalManagementTemperature2TransitionCount: readUint32LE(data, 220),
    thermalManagementTemperature1TotalTime: readUint32LE(data, 224),
    thermalManagementTemperature2TotalTime: readUint32LE(data, 228),
  };
}

/**
 * Parse a Firmware Slot Information log page (512 bytes).
 * @param {any} input
 * @returns {object}
 */
export function parseFirmwareSlotLog(input) {
  const data = bytes(input);
  if (data.length < 512) throw new RangeError('nvme: firmware slot log needs 512 bytes');
  const slots = [];
  for (let i = 0; i < 7; i++) {
    const base = 8 + i * 8;
    slots.push({
      slot: i + 1,
      active: (readUint32LE(data, 0) & 0x7) === i + 1,
      revision: ascii(data, base, 8),
    });
  }
  return {
    activeFirmwareSlot: readUint32LE(data, 0) & 0x7,
    nextActiveFirmwareSlot: (readUint32LE(data, 0) >>> 4) & 0x7,
    slots,
  };
}
