/**
 * HID over I2C (HIDI2C) transport codecs and a device model.
 *
 * The protocol is the Microsoft HID over I2C specification, version 1.0. A
 * HIDI2C device exposes six 16-bit registers, addressed little-endian:
 *
 *   0x0001 HID descriptor       (read, 30 bytes)
 *   0x0002 report descriptor    (read)
 *   0x0003 input report         (read)
 *   0x0004 output report        (write)
 *   0x0005 command              (write)
 *   0x0006 data                 (read/write)
 *
 * A command is a 16-bit little-endian value: the high byte is the 4-bit
 * opcode, and the low byte holds a 2-bit report type and a 4-bit report ID.
 * A report ID of 15 is a sentinel that appends a third byte with the real ID
 * (0..255). Input/output/data registers carry a 2-byte little-endian length
 * that includes those two length bytes; report data includes a report ID byte
 * when the report descriptor defines report IDs.
 *
 * The device model is an `I2cDevice`, so a real test drives it through the
 * transaction-level `I2cBus`: register-pointer writes, repeated starts,
 * input-report reads and command/data exchanges all go through the wire
 * framing. It models protocol state, not electrical timing; a caller supplies
 * input reports and observes output reports.
 */

import { concatBytes, toBytes } from '../stdlib/bytes.js';
import { WireFormatError, WireProtocolError } from '../errors.js';
import { I2cDevice } from './i2c.js';
import {
  HID_BOOT_KEYBOARD_DESCRIPTOR,
  HidKeyboardState,
  HidReportCodec,
  parseHidReportDescriptor,
} from './hid.js';

/** Registers defined by HID over I2C 1.0. */
export const HIDI2C_REGISTER = Object.freeze({
  HID_DESCRIPTOR: 0x0001,
  REPORT_DESCRIPTOR: 0x0002,
  INPUT_REPORT: 0x0003,
  OUTPUT_REPORT: 0x0004,
  COMMAND: 0x0005,
  DATA: 0x0006,
});

/** Command opcodes (the high byte's low nibble). */
export const HIDI2C_COMMAND = Object.freeze({
  RESET: 0x01,
  GET_REPORT: 0x02,
  SET_REPORT: 0x03,
  GET_IDLE: 0x04,
  SET_IDLE: 0x05,
  GET_PROTOCOL: 0x06,
  SET_PROTOCOL: 0x07,
  SET_POWER: 0x08,
});

/** Report type field in a command's low byte. */
export const HIDI2C_REPORT_TYPE = Object.freeze({
  INPUT: 0x01,
  OUTPUT: 0x02,
  FEATURE: 0x03,
});

export const HIDI2C_POWER = Object.freeze({ ON: 0x00, SLEEP: 0x01 });
export const HIDI2C_PROTOCOL = Object.freeze({ BOOT: 0x00, REPORT: 0x01 });
export const HIDI2C_DEFAULT_ADDRESS = 0x2c;

const COMMAND_NAMES = Object.freeze(Object.fromEntries(
  Object.entries(HIDI2C_COMMAND).map(([name, opcode]) => [opcode, name]),
));
const REPORT_TYPE_NAMES = Object.freeze({
  [HIDI2C_REPORT_TYPE.INPUT]: 'input',
  [HIDI2C_REPORT_TYPE.OUTPUT]: 'output',
  [HIDI2C_REPORT_TYPE.FEATURE]: 'feature',
  0x00: 'reserved',
});

/** @param {number} value */
function u16(value) {
  return [value & 0xff, (value >> 8) & 0xff];
}

/** @param {Uint8Array|number[]} bytes @param {number} offset */
function readU16(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

/** @param {string} field @param {number} value @param {number} [max] */
function checkU16(field, value, max = 0xffff) {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new WireFormatError(`${field} must be 0..${max} (got ${value})`, { field });
  }
  return value;
}

/** @param {string|number} command */
export function hidi2cCommandId(command) {
  if (typeof command === 'number') {
    if (!Number.isInteger(command) || command < 0 || command > 0x0f) {
      throw new WireFormatError(`HID over I2C command must be 0..15 (got ${command})`, {
        field: 'command',
      });
    }
    return command;
  }
  const name = String(command).trim().toUpperCase().replace(/[\s-]+/g, '_');
  const opcode = HIDI2C_COMMAND[name];
  if (opcode === undefined) {
    throw new WireFormatError(`unknown HID over I2C command ${JSON.stringify(command)}`, {
      field: 'command',
    });
  }
  return opcode;
}

/** @param {string|number} reportType */
export function hidi2cReportTypeId(reportType) {
  if (typeof reportType === 'number') {
    if (!Number.isInteger(reportType) || reportType < 0 || reportType > 3) {
      throw new WireFormatError(`report type must be 0..3 (got ${reportType})`, {
        field: 'reportType',
      });
    }
    return reportType;
  }
  const name = String(reportType).trim().toUpperCase().replace(/[\s-]+/g, '_');
  const type = HIDI2C_REPORT_TYPE[name];
  if (type === undefined) {
    throw new WireFormatError(`unknown report type ${JSON.stringify(reportType)}`, {
      field: 'reportType',
    });
  }
  return type;
}

/**
 * Encode the bytes that follow the command-register address.
 *
 * @param {string|number} command
 * @param {string|number|{reportType?: string|number, reportId?: number}} [reportType]
 * @param {number} [reportId]
 * @returns {Uint8Array} two bytes, or three when the report ID is >= 15
 */
export function encodeHidi2cCommand(command, reportType = 0, reportId = 0) {
  if (reportType && typeof reportType === 'object') {
    reportId = reportType.reportId ?? 0;
    reportType = reportType.reportType ?? 0;
  }
  const opcode = hidi2cCommandId(command);
  const type = hidi2cReportTypeId(reportType);
  checkU16('reportId', reportId, 0xff);
  const sentinel = reportId >= 0x0f;
  const low = (type << 4) | (sentinel ? 0x0f : reportId);
  return sentinel
    ? Uint8Array.of(low, opcode, reportId)
    : Uint8Array.of(low, opcode);
}

/**
 * Decode a command-register payload.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 */
export function decodeHidi2cCommand(input) {
  const bytes = toBytes(input);
  if (bytes.length < 2) {
    throw new WireFormatError('a HID over I2C command needs at least two bytes', {
      offset: bytes.length,
    });
  }
  if ((bytes[1] & 0xf0) !== 0) {
    throw new WireFormatError('HID over I2C command reserved bits must be zero', { offset: 1 });
  }
  const low = bytes[0];
  const opcode = bytes[1] & 0x0f;
  const reportType = (low >> 4) & 0x03;
  const idField = low & 0x0f;
  let reportId = idField;
  let length = 2;
  if (idField === 0x0f) {
    if (bytes.length < 3) {
      throw new WireFormatError('HID over I2C command uses the report-ID sentinel without a third byte', {
        offset: 2,
      });
    }
    reportId = bytes[2];
    length = 3;
  }
  return {
    command: opcode,
    commandName: COMMAND_NAMES[opcode] ?? `vendor-${opcode}`,
    reportType,
    reportTypeName: REPORT_TYPE_NAMES[reportType] ?? 'reserved',
    reportId,
    length,
  };
}

/**
 * Encode a 16-bit register address (little-endian).
 * @param {number} register
 * @returns {Uint8Array}
 */
export function encodeHidi2cRegister(register) {
  checkU16('register', register);
  return Uint8Array.of(register & 0xff, register >> 8);
}

/** @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input */
export function decodeHidi2cRegister(input) {
  const bytes = toBytes(input);
  if (bytes.length < 2) {
    throw new WireFormatError('a HID over I2C register address needs two bytes', {
      offset: bytes.length,
    });
  }
  return { register: readU16(bytes, 0), length: 2 };
}

/**
 * Encode the 30-byte HID descriptor.
 *
 * @param {{
 *   hidDescriptorLength?: number,
 *   bcdVersion?: number,
 *   reportDescriptorLength?: number,
 *   reportDescriptorRegister?: number,
 *   inputRegister?: number,
 *   maxInputLength?: number,
 *   outputRegister?: number,
 *   maxOutputLength?: number,
 *   commandRegister?: number,
 *   dataRegister?: number,
 *   vendorId?: number,
 *   productId?: number,
 *   versionId?: number,
 *   reserved?: number,
 * }} [opts]
 * @returns {Uint8Array}
 */
export function encodeHidi2cHidDescriptor(opts = {}) {
  const length = opts.hidDescriptorLength ?? 30;
  if (length !== 30) {
    throw new WireFormatError(`HID over I2C descriptor length must be 30 (got ${length})`, {
      field: 'hidDescriptorLength',
    });
  }
  const out = new Uint8Array(30);
  let offset = 0;
  const put = (value, field, max) => {
    out[offset++] = checkU16(field, value, max) & 0xff;
    out[offset++] = (checkU16(field, value, max) >> 8) & 0xff;
  };
  put(length, 'hidDescriptorLength');
  put(opts.bcdVersion ?? 0x0100, 'bcdVersion');
  put(opts.reportDescriptorLength ?? 0, 'reportDescriptorLength');
  put(opts.reportDescriptorRegister ?? HIDI2C_REGISTER.REPORT_DESCRIPTOR,
    'reportDescriptorRegister');
  put(opts.inputRegister ?? HIDI2C_REGISTER.INPUT_REPORT, 'inputRegister');
  put(opts.maxInputLength ?? 0, 'maxInputLength');
  put(opts.outputRegister ?? HIDI2C_REGISTER.OUTPUT_REPORT, 'outputRegister');
  put(opts.maxOutputLength ?? 0, 'maxOutputLength');
  put(opts.commandRegister ?? HIDI2C_REGISTER.COMMAND, 'commandRegister');
  put(opts.dataRegister ?? HIDI2C_REGISTER.DATA, 'dataRegister');
  put(opts.vendorId ?? 0, 'vendorId');
  put(opts.productId ?? 0, 'productId');
  put(opts.versionId ?? 0, 'versionId');
  const reserved = opts.reserved ?? 0;
  if (!Number.isInteger(reserved) || reserved < 0 || reserved > 0xffffffff) {
    throw new WireFormatError(`reserved must be a 32-bit value (got ${reserved})`, {
      field: 'reserved',
    });
  }
  out[offset++] = reserved & 0xff;
  out[offset++] = (reserved >> 8) & 0xff;
  out[offset++] = (reserved >> 16) & 0xff;
  out[offset++] = (reserved >> 24) & 0xff;
  return out;
}

/**
 * Decode and validate the 30-byte HID descriptor.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 */
export function decodeHidi2cHidDescriptor(input) {
  const bytes = toBytes(input);
  if (bytes.length < 30) {
    throw new WireFormatError(`HID over I2C descriptor needs 30 bytes (got ${bytes.length})`, {
      offset: bytes.length,
    });
  }
  const length = readU16(bytes, 0);
  if (length !== 30) {
    throw new WireFormatError(`HID over I2C descriptor length must be 30 (got ${length})`, {
      offset: 0,
    });
  }
  const reserved = (bytes[26] | (bytes[27] << 8) | (bytes[28] << 16) | (bytes[29] << 24)) >>> 0;
  return {
    length,
    hidDescriptorLength: length,
    bcdVersion: readU16(bytes, 2),
    reportDescriptorLength: readU16(bytes, 4),
    reportDescriptorRegister: readU16(bytes, 6),
    inputRegister: readU16(bytes, 8),
    maxInputLength: readU16(bytes, 10),
    outputRegister: readU16(bytes, 12),
    maxOutputLength: readU16(bytes, 14),
    commandRegister: readU16(bytes, 16),
    dataRegister: readU16(bytes, 18),
    vendorId: readU16(bytes, 20),
    productId: readU16(bytes, 22),
    versionId: readU16(bytes, 24),
    reserved,
    registers: {
      hidDescriptor: HIDI2C_REGISTER.HID_DESCRIPTOR,
      reportDescriptor: readU16(bytes, 6),
      input: readU16(bytes, 8),
      output: readU16(bytes, 12),
      command: readU16(bytes, 16),
      data: readU16(bytes, 18),
    },
  };
}

/**
 * Encode one register payload: a 2-byte length (including the length itself),
 * an optional report ID and the report bytes.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]|{data?: *, report?: *, reportId?: number}} data
 * @param {{reportId?: number, includeReportId?: boolean, label?: string}} [opts]
 * @returns {Uint8Array}
 */
export function encodeHidi2cReport(data, opts = {}) {
  let payload = data;
  let reportId = opts.reportId;
  if (data && typeof data === 'object' && !Array.isArray(data)
      && !ArrayBuffer.isView(data) && !(data instanceof ArrayBuffer)
      && ('data' in data || 'report' in data)) {
    payload = data.data ?? data.report;
    reportId = data.reportId ?? reportId;
  }
  const bytes = toBytes(payload);
  const includeReportId = opts.includeReportId
    ?? (reportId !== undefined && reportId !== null && reportId !== 0);
  if (includeReportId) {
    if (!Number.isInteger(reportId) || reportId < 1 || reportId > 0xff) {
      throw new WireFormatError(`report ID must be 1..255 (got ${reportId})`, {
        field: 'reportId',
      });
    }
  }
  const total = 2 + (includeReportId ? 1 : 0) + bytes.length;
  if (total > 0xffff) {
    throw new WireFormatError(`HID over I2C register payload is too long (${total} bytes)`, {
      field: 'length',
    });
  }
  const out = new Uint8Array(total);
  out[0] = total & 0xff;
  out[1] = total >> 8;
  let offset = 2;
  if (includeReportId) out[offset++] = reportId;
  out.set(bytes, offset);
  return out;
}

/** @param {...} args see encodeHidi2cReport */
export function encodeHidi2cInputReport(data, opts = {}) {
  return encodeHidi2cReport(data, opts);
}

/** @param {...} args see encodeHidi2cReport */
export function encodeHidi2cOutputReport(data, opts = {}) {
  return encodeHidi2cReport(data, opts);
}

/**
 * Decode a register payload. `hasReportId` must be true when the report
 * descriptor defines report IDs; a zero-length reset response is valid.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @param {{hasReportId?: boolean, reportId?: number, expectReportId?: number}} [opts]
 */
export function decodeHidi2cReport(input, opts = {}) {
  const bytes = toBytes(input);
  if (bytes.length < 2) {
    throw new WireFormatError('HID over I2C report payload needs a 2-byte length', {
      offset: bytes.length,
    });
  }
  const length = readU16(bytes, 0);
  if (length === 0) {
    return {
      length: 0,
      reportId: undefined,
      hasReportId: false,
      data: new Uint8Array(0),
      payload: new Uint8Array(0),
      raw: bytes.slice(0, 2),
    };
  }
  if (length < 2) {
    throw new WireFormatError(`HID over I2C report length must include the length field (got ${length})`, {
      offset: 0,
    });
  }
  if (length > bytes.length) {
    throw new WireFormatError(
      `HID over I2C report declares ${length} bytes but carries ${bytes.length}`,
      { offset: 0 },
    );
  }
  const payload = bytes.subarray(2, length);
  if (length === 2) {
    return {
      length,
      reportId: undefined,
      hasReportId: false,
      data: payload,
      payload,
      raw: bytes.slice(0, length),
    };
  }
  const hasReportId = opts.hasReportId
    ?? (opts.reportId !== undefined && opts.reportId !== 0);
  if (hasReportId && payload.length < 1) {
    throw new WireFormatError('HID over I2C report is missing its report ID', { offset: 2 });
  }
  const reportId = hasReportId ? payload[0] : undefined;
  if (hasReportId && reportId === 0) {
    throw new WireFormatError('HID over I2C report ID zero is reserved', { offset: 2 });
  }
  if (opts.expectReportId !== undefined && hasReportId && reportId !== opts.expectReportId) {
    throw new WireFormatError(
      `HID over I2C report ID ${reportId} does not match ${opts.expectReportId}`,
      { field: 'reportId' },
    );
  }
  return {
    length,
    reportId,
    hasReportId,
    data: hasReportId ? payload.subarray(1) : payload,
    payload,
    raw: bytes.slice(0, length),
  };
}

/** @param {...} args see decodeHidi2cReport */
export function decodeHidi2cInputReport(input, opts = {}) {
  return decodeHidi2cReport(input, opts);
}

/** @param {...} args see decodeHidi2cReport */
export function decodeHidi2cOutputReport(input, opts = {}) {
  return decodeHidi2cReport(input, opts);
}

function reportKey(kind, reportId) {
  return `${kind}:${reportId}`;
}

/**
 * A transaction-level HID over I2C device.
 *
 * The model implements register selection, command decoding, command/data
 * exchanges, input-report queuing and output-report decoding. It does not
 * schedule GPIO interrupts: a caller queues input reports, then reads the
 * input register exactly as a system driver would after an interrupt.
 *
 * ```js
 * const device = new Hidi2cDevice({ address: 0x2c });
 * const bus = new I2cBus();
 * bus.addDevice(device);
 * device.queueInputReport(encodeBootKeyboardReport({ keys: ['A'] }));
 * const report = device.readInputReport();
 * ```
 */
export class Hidi2cDevice extends I2cDevice {
  /**
   * @param {{
   *   address?: number,
   *   tenBit?: boolean,
   *   name?: string,
   *   reportDescriptor?: Uint8Array|ArrayBuffer|ArrayBufferView|number[],
   *   bcdVersion?: number,
   *   vendorId?: number,
   *   productId?: number,
   *   versionId?: number,
   *   maxInputLength?: number,
   *   maxOutputLength?: number,
   *   idle?: number,
   *   onReport?: (report: Record<string, any>) => void,
   *   onCommand?: (command: Record<string, any>, device: Hidi2cDevice) => void,
   * }} [opts]
   */
  constructor(opts = {}) {
    const address = opts.address ?? HIDI2C_DEFAULT_ADDRESS;
    super(address, { name: opts.name ?? `hidi2c@0x${address.toString(16)}`, tenBit: opts.tenBit });
    this.reportDescriptor = toBytes(opts.reportDescriptor ?? HID_BOOT_KEYBOARD_DESCRIPTOR);
    this.parsedDescriptor = parseHidReportDescriptor(this.reportDescriptor);
    this.codec = new HidReportCodec(this.parsedDescriptor);

    const inputReports = this.parsedDescriptor.reports.filter((r) => r.kind === 'input');
    const outputReports = this.parsedDescriptor.reports.filter((r) => r.kind === 'output');
    const featureReports = this.parsedDescriptor.reports.filter((r) => r.kind === 'feature');
    this.usesReportIds = this.parsedDescriptor.reports.some((r) => r.reportId !== 0);
    this.inputUsesReportIds = inputReports.some((r) => r.reportId !== 0);
    this.outputUsesReportIds = outputReports.some((r) => r.reportId !== 0);
    this.maxInputReportLength = inputReports.length
      ? Math.max(...inputReports.map((r) => r.byteLength)) + (this.inputUsesReportIds ? 1 : 0)
      : 0;
    this.maxOutputReportLength = outputReports.length
      ? Math.max(...outputReports.map((r) => r.byteLength)) + (this.outputUsesReportIds ? 1 : 0)
      : 0;

    this.hidDescriptor = encodeHidi2cHidDescriptor({
      bcdVersion: opts.bcdVersion ?? 0x0100,
      reportDescriptorLength: this.reportDescriptor.length,
      maxInputLength: opts.maxInputLength ?? (this.maxInputReportLength + 2),
      maxOutputLength: opts.maxOutputLength
        ?? (this.maxOutputReportLength ? this.maxOutputReportLength + 2 : 0),
      vendorId: opts.vendorId ?? 0,
      productId: opts.productId ?? 0,
      versionId: opts.versionId ?? 0,
    });
    this.hidDescriptorFields = decodeHidi2cHidDescriptor(this.hidDescriptor);

    this.register = 0;
    /** @type {number[]} */
    this.pending = [];
    this.readBuffer = new Uint8Array(0);
    this.readOffset = 0;
    this.resetPending = false;
    this.power = HIDI2C_POWER.ON;
    this.protocol = HIDI2C_PROTOCOL.REPORT;
    this.idle = opts.idle ?? 0;
    this.leds = 0;
    this.dataResponse = new Uint8Array(0);
    this.pendingCommand = null;
    /** @type {Map<string, Uint8Array>} */
    this.featureReportState = new Map();
    /** @type {Map<string, Uint8Array>} */
    this.lastInputReports = new Map();
    /** @type {Map<string, Uint8Array>} */
    this.lastOutputReports = new Map();
    /** @type {Uint8Array[]} */
    this.inputReports = [];
    /** @type {Array<Record<string, any>>} */
    this.commandLog = [];
    /** @type {Array<Record<string, any>>} */
    this.reportLog = [];
    this.onReport = opts.onReport ?? null;
    this.onCommand = opts.onCommand ?? null;
    this.bus = null;
  }

  /** Attach this device to a bus and keep the bus for bus-side helpers. */
  attach(bus) {
    this.bus = bus;
    bus.addDevice(this);
    return this;
  }

  /**
   * Queue an input report for the next input-register read.
   *
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} data report bytes
   * @param {{reportId?: number, includeReportId?: boolean, decode?: boolean}} [opts]
   * @returns {Uint8Array} the framed register payload
   */
  queueInputReport(data, opts = {}) {
    const reportId = opts.reportId ?? 0;
    const includeReportId = opts.includeReportId
      ?? (this.inputUsesReportIds && reportId !== 0);
    const bytes = toBytes(data);
    const payload = encodeHidi2cReport(bytes, { reportId, includeReportId });
    this.inputReports.push(payload);
    this.lastInputReports.set(reportKey('input', reportId), bytes.slice());
    if (opts.decode !== false) {
      const decoded = this.codec.decode(reportId, bytes, { kind: 'input' });
      this.reportLog.push({
        kind: 'input',
        reportId,
        data: bytes.slice(),
        values: decoded.values,
        payload,
      });
      this.onReport?.({
        kind: 'input',
        reportId,
        data: bytes.slice(),
        values: decoded.values,
        decoded,
        payload,
      });
    }
    return payload;
  }

  /** Queue a boot-keyboard report from a `HidKeyboardState`. */
  queueKeyboardState(state) {
    if (!(state instanceof HidKeyboardState)) {
      throw new TypeError('queueKeyboardState needs a HidKeyboardState');
    }
    return this.queueInputReport(state.report(), { reportId: state.reportId ?? 0 });
  }

  /**
   * Read the HID descriptor through the bus.
   * @returns {ReturnType<typeof decodeHidi2cHidDescriptor>}
   */
  readHidDescriptor() {
    return decodeHidi2cHidDescriptor(
      this._readRegister(HIDI2C_REGISTER.HID_DESCRIPTOR, 30),
    );
  }

  /** Read and return the report descriptor through the bus. */
  readReportDescriptor() {
    const descriptor = this.readHidDescriptor();
    return this._readRegister(descriptor.reportDescriptorRegister, descriptor.reportDescriptorLength);
  }

  /**
   * Send a command to the command register.
   * @param {string|number} command
   * @param {string|number} [reportType]
   * @param {number} [reportId]
   */
  sendCommand(command, reportType = 0, reportId = 0) {
    const bytes = encodeHidi2cCommand(command, reportType, reportId);
    this._writeRegister(this.hidDescriptorFields.commandRegister, bytes);
    return bytes;
  }

  /** @param {number} power HIDI2C_POWER value */
  setPower(power = HIDI2C_POWER.ON) {
    if (power !== HIDI2C_POWER.ON && power !== HIDI2C_POWER.SLEEP) {
      throw new WireFormatError(`power state must be 0 or 1 (got ${power})`, { field: 'power' });
    }
    this.sendCommand(HIDI2C_COMMAND.SET_POWER, 0, power);
    return this.power;
  }

  /** @param {number} protocol HIDI2C_PROTOCOL value */
  setProtocol(protocol = HIDI2C_PROTOCOL.REPORT) {
    if (protocol !== HIDI2C_PROTOCOL.BOOT && protocol !== HIDI2C_PROTOCOL.REPORT) {
      throw new WireFormatError(`protocol must be 0 or 1 (got ${protocol})`, {
        field: 'protocol',
      });
    }
    this.sendCommand(HIDI2C_COMMAND.SET_PROTOCOL, 0, protocol);
    return this.protocol;
  }

  /** Read the current protocol through GET_PROTOCOL. */
  getProtocol() {
    this.sendCommand(HIDI2C_COMMAND.GET_PROTOCOL, 0, 0);
    const report = this._readData(3);
    return report.data[0] ?? 0;
  }

  /** Read the current idle rate through GET_IDLE. */
  getIdle() {
    this.sendCommand(HIDI2C_COMMAND.GET_IDLE, 0, 0);
    const report = this._readData(3);
    return report.data[0] ?? 0;
  }

  /**
   * Set the idle rate. The idle value travels in the data register.
   * @param {number} idle
   * @param {number} [reportId]
   */
  setIdle(idle, reportId = 0) {
    checkU16('idle', idle, 0xff);
    checkU16('reportId', reportId, 0xff);
    this.sendCommand(HIDI2C_COMMAND.SET_IDLE, 0, reportId);
    this._writeRegister(
      this.hidDescriptorFields.dataRegister,
      encodeHidi2cReport(Uint8Array.of(idle), { includeReportId: false }),
    );
    return idle;
  }

  /**
   * Issue RESET and consume the zero-length reset response from the input
   * register.
   * @returns {Uint8Array} the reset response (normally two zero bytes)
   */
  reset() {
    this.sendCommand(HIDI2C_COMMAND.RESET, 0, 0);
    return this._readRegister(this.hidDescriptorFields.inputRegister, 2);
  }

  /**
   * Read one input report. A reset response has length zero and is returned
   * as an empty `data` array.
   * @param {number} [length]
   */
  readInputReport(length = this.hidDescriptorFields.maxInputLength) {
    const bytes = this._readRegister(this.hidDescriptorFields.inputRegister, length);
    return decodeHidi2cReport(bytes, { hasReportId: this.inputUsesReportIds });
  }

  /**
   * Send an output report through the output register.
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} data
   * @param {{reportId?: number, includeReportId?: boolean}} [opts]
   */
  sendOutputReport(data, opts = {}) {
    const reportId = opts.reportId ?? 0;
    const includeReportId = opts.includeReportId
      ?? (this.outputUsesReportIds && reportId !== 0);
    const payload = encodeHidi2cReport(data, { reportId, includeReportId });
    this._writeRegister(this.hidDescriptorFields.outputRegister, payload);
    return payload;
  }

  /**
   * GET_REPORT through the command and data registers.
   * @param {number} [reportId]
   * @param {{reportType?: string|number, hasReportId?: boolean}} [opts]
   */
  getReport(reportId = 0, opts = {}) {
    const reportType = opts.reportType ?? 'input';
    this.sendCommand(HIDI2C_COMMAND.GET_REPORT, reportType, reportId);
    return this._readData(0xffff, {
      hasReportId: opts.hasReportId ?? (this.usesReportIds && reportId !== 0),
    });
  }

  /**
   * SET_REPORT through the command and data registers.
   * @param {number} [reportId]
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} data
   * @param {{reportType?: string|number, hasReportId?: boolean}} [opts]
   */
  setReport(reportId, data, opts = {}) {
    const reportType = opts.reportType ?? 'output';
    const hasReportId = opts.hasReportId ?? (this.usesReportIds && reportId !== 0);
    this.sendCommand(HIDI2C_COMMAND.SET_REPORT, reportType, reportId);
    const payload = encodeHidi2cReport(data, {
      reportId,
      includeReportId: hasReportId,
    });
    this._writeRegister(this.hidDescriptorFields.dataRegister, payload);
    return payload;
  }

  /** @param {number} register @param {number} length */
  _readRegister(register, length) {
    if (!this.bus) {
      throw new WireProtocolError('Hidi2cDevice is not attached to an I2cBus', { register });
    }
    if (!Number.isInteger(length) || length < 0) {
      throw new RangeError(`register read length must be a non-negative integer (got ${length})`);
    }
    return this.bus.writeRead(this.address, encodeHidi2cRegister(register), length).data;
  }

  /** @param {number} register @param {Uint8Array|number[]} data */
  _writeRegister(register, data) {
    if (!this.bus) {
      throw new WireProtocolError('Hidi2cDevice is not attached to an I2cBus', { register });
    }
    const result = this.bus.write(this.address, concatBytes(encodeHidi2cRegister(register), data));
    if (!result.acked) {
      throw new WireProtocolError('HID over I2C device NACKed the write', { register });
    }
    return result;
  }

  /**
   * Read a length-prefixed data-register response.
   * @param {number} [maxLength]
   * @param {{hasReportId?: boolean}} [opts]
   */
  _readData(maxLength = 0xffff, opts = {}) {
    const head = this._readRegister(this.hidDescriptorFields.dataRegister, 2);
    if (head.length < 2) {
      throw new WireFormatError('data register response is truncated', { offset: head.length });
    }
    const length = readU16(head, 0);
    if (length < 2) {
      throw new WireFormatError(`data register length must be at least 2 (got ${length})`, {
        offset: 0,
      });
    }
    if (length > maxLength) {
      throw new WireFormatError(`data register response is ${length} bytes, limit ${maxLength}`, {
        offset: 0,
      });
    }
    const bytes = this._readRegister(this.hidDescriptorFields.dataRegister, length);
    return decodeHidi2cReport(bytes, { hasReportId: opts.hasReportId ?? false });
  }

  /** @param {Record<string, any>} context */
  onStart(context) {
    if (context.read) {
      this.readBuffer = this._buildReadBuffer();
      this.readOffset = 0;
    } else {
      this.pending = [];
      this.readBuffer = new Uint8Array(0);
      this.readOffset = 0;
    }
  }

  /**
   * @param {number} byte
   * @param {Record<string, any>} _context
   * @returns {boolean}
   */
  writeByte(byte, _context) {
    this.pending.push(byte & 0xff);
    if (this.pending.length === 2) {
      this.register = this.pending[0] | (this.pending[1] << 8);
    }
    return true;
  }

  /** @param {Record<string, any>} context */
  onStop(context) {
    if (!context.read && this.pending.length > 2) {
      const bytes = Uint8Array.from(this.pending);
      this.pending = [];
      this._handleRegisterWrite(bytes);
      return;
    }
    this.pending = [];
  }

  /** @param {Record<string, any>} _context */
  readByte(_context) {
    const byte = this.readBuffer[this.readOffset] ?? 0;
    this.readOffset++;
    return byte;
  }

  _buildReadBuffer() {
    switch (this.register) {
      case HIDI2C_REGISTER.HID_DESCRIPTOR:
        return this.hidDescriptor;
      case HIDI2C_REGISTER.REPORT_DESCRIPTOR:
        return this.reportDescriptor;
      case HIDI2C_REGISTER.INPUT_REPORT:
        if (this.resetPending) {
          this.resetPending = false;
          return Uint8Array.of(0, 0);
        }
        return this.inputReports.shift() ?? new Uint8Array(0);
      case HIDI2C_REGISTER.DATA:
        return this.dataResponse;
      default:
        return new Uint8Array(0);
    }
  }

  /** @param {Uint8Array} bytes register address followed by payload */
  _handleRegisterWrite(bytes) {
    const register = readU16(bytes, 0);
    const payload = bytes.subarray(2);
    switch (register) {
      case HIDI2C_REGISTER.COMMAND:
        if (payload.length === 0) {
          throw new WireFormatError('command register write has no command', { register });
        }
        this._handleCommand(payload);
        break;
      case HIDI2C_REGISTER.DATA:
        this._handleData(payload);
        break;
      case HIDI2C_REGISTER.OUTPUT_REPORT:
        this._handleOutputReport(payload);
        break;
      case HIDI2C_REGISTER.HID_DESCRIPTOR:
      case HIDI2C_REGISTER.REPORT_DESCRIPTOR:
      case HIDI2C_REGISTER.INPUT_REPORT:
        throw new WireProtocolError(
          `HID over I2C register 0x${register.toString(16).padStart(4, '0')} is read-only`,
          { register },
        );
      default:
        throw new WireProtocolError(
          `unsupported HID over I2C register 0x${register.toString(16).padStart(4, '0')}`,
          { register },
        );
    }
  }

  /** @param {Uint8Array} payload */
  _handleCommand(payload) {
    const command = decodeHidi2cCommand(payload);
    this.commandLog.push(command);
    this.onCommand?.(command, this);
    switch (command.command) {
      case HIDI2C_COMMAND.RESET:
        this._resetState();
        this.resetPending = true;
        break;
      case HIDI2C_COMMAND.GET_REPORT:
        this.dataResponse = this._getReportPayload(command);
        break;
      case HIDI2C_COMMAND.SET_REPORT:
        this.pendingCommand = command;
        break;
      case HIDI2C_COMMAND.GET_IDLE:
        this.dataResponse = encodeHidi2cReport(Uint8Array.of(this.idle), {
          includeReportId: false,
        });
        break;
      case HIDI2C_COMMAND.SET_IDLE:
        this.pendingCommand = command;
        break;
      case HIDI2C_COMMAND.GET_PROTOCOL:
        this.dataResponse = encodeHidi2cReport(Uint8Array.of(this.protocol), {
          includeReportId: false,
        });
        break;
      case HIDI2C_COMMAND.SET_PROTOCOL:
        if (command.reportId !== HIDI2C_PROTOCOL.BOOT
            && command.reportId !== HIDI2C_PROTOCOL.REPORT) {
          throw new WireProtocolError(`invalid HID protocol ${command.reportId}`, {
            field: 'protocol',
          });
        }
        this.protocol = command.reportId;
        break;
      case HIDI2C_COMMAND.SET_POWER:
        if (command.reportId !== HIDI2C_POWER.ON && command.reportId !== HIDI2C_POWER.SLEEP) {
          throw new WireProtocolError(`invalid HID power state ${command.reportId}`, {
            field: 'power',
          });
        }
        this.power = command.reportId;
        break;
      default:
        throw new WireProtocolError(
          `unsupported HID over I2C command 0x${command.command.toString(16)}`,
          { command: command.command },
        );
    }
  }

  /** @param {Record<string, any>} command */
  _getReportPayload(command) {
    const key = reportKey(command.reportTypeName, command.reportId);
    const hasReportId = this.usesReportIds && command.reportId !== 0;
    let data;
    if (command.reportType === HIDI2C_REPORT_TYPE.INPUT) {
      data = this.lastInputReports.get(key);
      if (!data) data = this._zeroReport(command.reportTypeName, command.reportId);
    } else if (command.reportType === HIDI2C_REPORT_TYPE.FEATURE) {
      data = this.featureReportState.get(key);
      if (!data) data = this._zeroReport(command.reportTypeName, command.reportId);
    } else {
      // Output reports are not readable through GET_REPORT.
      return encodeHidi2cReport(new Uint8Array(0), { includeReportId: false });
    }
    return encodeHidi2cReport(data, { reportId: command.reportId, includeReportId: hasReportId });
  }

  /** @param {string} kind @param {number} reportId */
  _zeroReport(kind, reportId) {
    try {
      return new Uint8Array(this.codec.getReport(kind, reportId).byteLength);
    } catch {
      return new Uint8Array(0);
    }
  }

  /** @param {Uint8Array} payload */
  _handleData(payload) {
    const command = this.pendingCommand;
    if (!command) {
      throw new WireProtocolError('data register write without a command');
    }
    const hasReportId = this.usesReportIds && command.reportId !== 0;
    const report = decodeHidi2cReport(payload, { hasReportId });
    if (command.command === HIDI2C_COMMAND.SET_REPORT) {
      const key = reportKey(command.reportTypeName, command.reportId);
      if (command.reportType === HIDI2C_REPORT_TYPE.FEATURE) {
        this.featureReportState.set(key, report.data.slice());
      } else if (command.reportType === HIDI2C_REPORT_TYPE.OUTPUT) {
        this.lastOutputReports.set(key, report.data.slice());
        this._applyOutputReport(command.reportId, report.data);
      } else if (command.reportType === HIDI2C_REPORT_TYPE.INPUT) {
        this.lastInputReports.set(key, report.data.slice());
      }
    } else if (command.command === HIDI2C_COMMAND.SET_IDLE) {
      this.idle = report.data[0] ?? 0;
    } else {
      throw new WireProtocolError(
        `HID over I2C command ${command.commandName} does not take data`,
        { command: command.command },
      );
    }
    this.pendingCommand = null;
  }

  /** @param {Uint8Array} payload */
  _handleOutputReport(payload) {
    const report = decodeHidi2cReport(payload, {
      hasReportId: this.outputUsesReportIds,
    });
    const reportId = report.reportId ?? 0;
    this.lastOutputReports.set(reportKey('output', reportId), report.data.slice());
    this._applyOutputReport(reportId, report.data);
  }

  /** @param {number} reportId @param {Uint8Array} data */
  _applyOutputReport(reportId, data) {
    let decoded = null;
    try {
      decoded = this.codec.decode(reportId, data, { kind: 'output' });
    } catch (error) {
      if (!(error instanceof WireFormatError)) throw error;
    }
    let leds = 0;
    if (decoded) {
      for (const [usage, value] of Object.entries(decoded.values)) {
        if (!usage.startsWith('8:')) continue;
        const id = Number(usage.slice(2));
        if (id >= 1 && id <= 5 && value) leds |= 1 << (id - 1);
      }
    }
    this.leds = leds;
    const record = {
      kind: 'output',
      reportId,
      data: data.slice(),
      leds,
      decoded,
      payload: null,
    };
    this.reportLog.push(record);
    this.onReport?.(record);
  }

  _resetState() {
    this.power = HIDI2C_POWER.ON;
    this.protocol = HIDI2C_PROTOCOL.REPORT;
    this.idle = 0;
    this.leds = 0;
    this.dataResponse = new Uint8Array(0);
    this.pendingCommand = null;
    this.featureReportState.clear();
    this.inputReports = [];
    this.lastInputReports.clear();
    this.lastOutputReports.clear();
  }
}
