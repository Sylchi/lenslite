/**
 * HID 1.11 report descriptors, report codecs, boot-protocol reports and a
 * descriptor builder.
 *
 * USB transport lives in `usb.js`, which re-exports these names for existing
 * callers. HID over I2C lives in `hidi2c.js`.
 *
 * Reports are plain bit fields: the codec is LSB-first and knows nothing about
 * endpoints or interrupts. Values may be supplied as a flat array in control
 * order or as an object keyed by `"usagePage:usage"` (or a numeric usage ID).
 * Boot keyboard/mouse helpers cover the two fixed reports from the HID
 * specification; `HidKeyboardState` turns key up/down events into those
 * reports, with the six-key limit and ErrorRollOver behaviour.
 */

import { toBytes } from '../stdlib/bytes.js';
import { WireFormatError } from '../errors.js';

// ---------------------------------------------------------------------------
// Report descriptors and reports
// ---------------------------------------------------------------------------

const HID_ITEM_TYPE = ['main', 'global', 'local', 'reserved'];
const HID_ITEM_TYPE_BITS = Object.freeze({ main: 0, global: 1, local: 2 });
const HID_SIGNED_ITEM_TAGS = new Set([0x1, 0x2, 0x3, 0x4, 0x5]);

function hidUnsigned(data, size) {
  let value = 0;
  for (let i = 0; i < size; i++) value |= data[i] << (8 * i);
  return value >>> 0;
}

function hidSigned(data, size) {
  if (size === 0) return 0;
  const value = hidUnsigned(data, size);
  const bits = size * 8;
  const sign = 1 << (bits - 1);
  return (value & sign) ? value - (1 << bits) : value;
}

function hidUsageFromData(data, size, usagePage) {
  if (size >= 4) {
    return { page: (data >>> 16) & 0xffff, id: data & 0xffff };
  }
  return { page: usagePage, id: data & 0xffff };
}

function hidUsageKey(usage) {
  return `${usage.page}:${usage.id}`;
}

/**
 * Parse a HID report descriptor into items, collections and report fields.
 *
 * The parser follows the HID 1.11 item grammar: short items with 0/1/2/4-byte
 * data, and long items (0xFE prefix). Global state is push/pop capable and
 * local usages reset after each main item. Report fields are laid out in the
 * order they appear, so the resulting bit offsets are directly usable.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 */
export function parseHidReportDescriptor(input) {
  const bytes = toBytes(input);
  const items = [];
  const fields = [];
  const collections = [];
  const reports = new Map();
  const collectionStack = [];
  const globalStack = [];

  let global = {
    usagePage: 0,
    logicalMin: 0,
    logicalMax: 0,
    physicalMin: 0,
    physicalMax: 0,
    unitExponent: 0,
    unit: 0,
    reportSize: 0,
    reportId: 0,
    reportCount: 0,
  };
  let local = {
    usages: [],
    usageMinimum: null,
    usageMaximum: null,
    designators: [],
    strings: [],
    delimiter: 0,
  };
  let offset = 0;

  const resetLocal = () => {
    local = {
      usages: [],
      usageMinimum: null,
      usageMaximum: null,
      designators: [],
      strings: [],
      delimiter: 0,
    };
  };

  while (offset < bytes.length) {
    const prefix = bytes[offset++];
    if (prefix === 0xfe) {
      if (offset + 2 > bytes.length) {
        throw new WireFormatError('HID long item header is truncated', { offset });
      }
      const size = bytes[offset++];
      const tag = bytes[offset++];
      if (offset + size > bytes.length) {
        throw new WireFormatError('HID long item data is truncated', { offset });
      }
      const data = bytes.slice(offset, offset + size);
      offset += size;
      items.push({ type: 'long', tag, size, data: [...data], offset: offset - size - 3 });
      continue;
    }

    const sizeCode = prefix & 0x03;
    const size = sizeCode === 3 ? 4 : sizeCode;
    const typeCode = (prefix >> 2) & 0x03;
    const tag = (prefix >> 4) & 0x0f;
    const itemOffset = offset - 1;
    if (offset + size > bytes.length) {
      throw new WireFormatError('HID item data is truncated', { offset: itemOffset });
    }
    const rawData = bytes.slice(offset, offset + size);
    offset += size;
    const data = hidUnsigned(rawData, size);
    const type = HID_ITEM_TYPE[typeCode];
    items.push({ type, tag, size, data, offset: itemOffset, raw: [...rawData] });

    if (type === 'global') {
      switch (tag) {
        case 0x0: global.usagePage = data & 0xffff; break;
        case 0x1: global.logicalMin = hidSigned(rawData, size); break;
        case 0x2: global.logicalMax = hidSigned(rawData, size); break;
        case 0x3: global.physicalMin = hidSigned(rawData, size); break;
        case 0x4: global.physicalMax = hidSigned(rawData, size); break;
        case 0x5: global.unitExponent = hidSigned(rawData, size); break;
        case 0x6: global.unit = data; break;
        case 0x7: global.reportSize = data; break;
        case 0x8: global.reportId = data & 0xff; break;
        case 0x9: global.reportCount = data; break;
        case 0xa: globalStack.push({ ...global }); break;
        case 0xb:
          if (globalStack.length === 0) {
            throw new WireFormatError('HID pop item without a matching push', { offset: itemOffset });
          }
          global = globalStack.pop();
          break;
        default:
          break;
      }
      continue;
    }

    if (type === 'local') {
      switch (tag) {
        case 0x0:
          local.usages.push(hidUsageFromData(data, size, global.usagePage));
          break;
        case 0x1:
          local.usageMinimum = hidUsageFromData(data, size, global.usagePage);
          break;
        case 0x2:
          local.usageMaximum = hidUsageFromData(data, size, global.usagePage);
          break;
        case 0x3:
          local.designators.push(data);
          break;
        case 0x4:
          local.strings.push(data);
          break;
        case 0x5:
          local.delimiter = data;
          break;
        default:
          break;
      }
      continue;
    }

    if (type !== 'main') continue;

    if (tag === 0x8 || tag === 0x9 || tag === 0xb) {
      const kind = tag === 0x8 ? 'input' : tag === 0x9 ? 'output' : 'feature';
      const usages = [];
      if (local.usageMinimum && local.usageMaximum) {
        const min = local.usageMinimum.id;
        const max = local.usageMaximum.id;
        const page = local.usageMinimum.page;
        if (max < min) {
          throw new WireFormatError('HID usage maximum is less than the minimum', {
            offset: itemOffset,
          });
        }
        if (max - min > 0xffff) {
          throw new WireFormatError('HID usage range is unreasonably large', { offset: itemOffset });
        }
        for (let id = min; id <= max; id++) usages.push({ page, id });
      }
      usages.push(...local.usages);
      if (usages.length === 0) usages.push({ page: global.usagePage, id: 0 });

      const reportId = global.reportId;
      const key = `${kind}:${reportId}`;
      if (!reports.has(key)) {
        reports.set(key, {
          kind,
          reportId,
          fields: [],
          bitLength: 0,
          collections: collectionStack.slice(),
        });
      }
      const report = reports.get(key);
      const bitOffset = report.bitLength;
      const totalBits = global.reportSize * global.reportCount;
      const flags = {
        constant: (data & 1) !== 0,
        variable: (data & 2) !== 0,
        relative: (data & 4) !== 0,
        wrap: (data & 8) !== 0,
        nonlinear: (data & 0x10) !== 0,
        noPreferred: (data & 0x20) !== 0,
        nullState: (data & 0x40) !== 0,
        volatile: (data & 0x80) !== 0,
        bufferedBytes: (data & 0x100) !== 0,
      };
      const field = {
        kind,
        reportId,
        bitOffset,
        reportSize: global.reportSize,
        reportCount: global.reportCount,
        totalBits,
        usagePage: global.usagePage,
        usages,
        logicalMin: global.logicalMin,
        logicalMax: global.logicalMax,
        physicalMin: global.physicalMin,
        physicalMax: global.physicalMax,
        unit: global.unit,
        unitExponent: global.unitExponent,
        flags,
        collection: collectionStack.slice(),
        offset: itemOffset,
      };
      report.fields.push(field);
      report.bitLength += totalBits;
      fields.push(field);
      resetLocal();
      continue;
    }

    if (tag === 0xa) {
      const usages = local.usages.slice();
      if (local.usageMinimum && local.usageMaximum) {
        for (let id = local.usageMinimum.id; id <= local.usageMaximum.id; id++) {
          usages.push({ page: local.usageMinimum.page, id });
        }
      }
      const collection = {
        type: data,
        typeName: HID_COLLECTION_TYPES[data] ?? `collection-${data}`,
        usages,
        depth: collectionStack.length,
        offset: itemOffset,
      };
      collectionStack.push(collection);
      collections.push(collection);
      resetLocal();
      continue;
    }

    if (tag === 0xc) {
      if (collectionStack.length === 0) {
        throw new WireFormatError('HID end-collection without a collection', { offset: itemOffset });
      }
      collectionStack.pop();
      resetLocal();
      continue;
    }

    resetLocal();
  }

  if (collectionStack.length !== 0) {
    throw new WireFormatError('HID report descriptor has an unterminated collection', {
      offset: bytes.length,
    });
  }

  const reportList = [...reports.values()];
  for (const report of reportList) {
    report.byteLength = Math.ceil(report.bitLength / 8);
  }
  return {
    items,
    fields,
    collections,
    reports: reportList,
    reportIds: [...new Set(reportList.map((r) => r.reportId))].sort((a, b) => a - b),
  };
}

export const HID_COLLECTION_TYPES = Object.freeze({
  0x00: 'physical',
  0x01: 'application',
  0x02: 'logical',
  0x03: 'report',
  0x04: 'named-array',
  0x05: 'usage-switch',
  0x06: 'usage-modifier',
});

const HID_REPORT_KINDS = ['input', 'output', 'feature'];

function readReportBits(buffer, bitOffset, bitCount) {
  let value = 0;
  for (let i = 0; i < bitCount; i++) {
    const position = bitOffset + i;
    const byte = buffer[position >> 3] ?? 0;
    value |= ((byte >> (position & 7)) & 1) << i;
  }
  return value >>> 0;
}

function writeReportBits(buffer, bitOffset, bitCount, value) {
  for (let i = 0; i < bitCount; i++) {
    const position = bitOffset + i;
    const byteIndex = position >> 3;
    const mask = 1 << (position & 7);
    if ((value >> i) & 1) buffer[byteIndex] |= mask;
    else buffer[byteIndex] &= ~mask;
  }
}

function signExtend(value, bits) {
  const sign = 1 << (bits - 1);
  return (value & sign) ? value - (1 << bits) : value;
}

function lookupReportValue(values, field, index) {
  if (values == null) return undefined;
  const usage = field.usages[Math.min(index, field.usages.length - 1)];
  if (Array.isArray(values) || ArrayBuffer.isView(values)) {
    if (index < values.length && values[index] !== undefined) return values[index];
    const flat = field.controlOffset + index;
    if (flat < values.length && values[flat] !== undefined) return values[flat];
    return undefined;
  }
  if (typeof values === 'object') {
    if (usage) {
      const key = hidUsageKey(usage);
      if (key in values) {
        const value = values[key];
        return Array.isArray(value) ? value[index] : value;
      }
      if (String(usage.id) in values) {
        const value = values[String(usage.id)];
        return Array.isArray(value) ? value[index] : value;
      }
      return undefined;
    }
    const flat = field.controlOffset + index;
    if (String(flat) in values) return values[String(flat)];
    if (String(index) in values) return values[String(index)];
  }
  return undefined;
}

/**
 * Encode/decode HID reports described by a parsed report descriptor.
 *
 * Reports are addressed by kind (`input`, `output`, `feature`) and report ID;
 * a descriptor without report IDs uses ID 0. Values may be supplied as a flat
 * array in control order or as an object keyed by `"usagePage:usage"` (or by
 * numeric usage ID). Array fields consume plain numeric values.
 */
export class HidReportCodec {
  /** @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]|Record<string, any>} descriptor */
  constructor(descriptor) {
    this.descriptor = descriptor && Array.isArray(descriptor.reports)
      ? descriptor
      : parseHidReportDescriptor(descriptor);
    this.reports = new Map();
    for (const report of this.descriptor.reports) {
      let controlOffset = 0;
      for (const field of report.fields) {
        field.controlOffset = controlOffset;
        controlOffset += field.reportCount;
      }
      this.reports.set(`${report.kind}:${report.reportId}`, report);
    }
  }

  /** @returns {number[]} */
  reportIds() {
    return this.descriptor.reportIds.slice();
  }

  /** @param {string} kind @param {number} reportId */
  getReport(kind, reportId = 0) {
    const report = this.reports.get(`${kind}:${reportId}`);
    if (!report) {
      throw new WireFormatError(`HID descriptor has no ${kind} report with ID ${reportId}`, {
        field: 'reportId',
      });
    }
    return report;
  }

  /**
   * Encode a report.
   * @param {number|Record<string, any>} reportId report ID, or a values object
   * @param {Record<string, any>|number[]} [values]
   * @param {{kind?: 'input'|'output'|'feature'}} [opts]
   * @returns {Uint8Array}
   */
  encode(reportId, values, opts = {}) {
    if (typeof reportId === 'object' && reportId !== null) {
      opts = values ?? {};
      values = reportId;
      reportId = opts.reportId ?? 0;
    }
    const kind = opts.kind ?? 'input';
    if (!HID_REPORT_KINDS.includes(kind)) {
      throw new WireFormatError(`unknown HID report kind ${kind}`, { field: 'kind' });
    }
    const report = this.getReport(kind, reportId ?? 0);
    const out = new Uint8Array(report.byteLength);
    for (const field of report.fields) {
      if (field.flags.constant) continue;
      const controlValues = [];
      for (let i = 0; i < field.reportCount; i++) {
        const value = lookupReportValue(values, field, i);
        controlValues.push(value ?? 0);
      }
      if (field.flags.variable) {
        for (let i = 0; i < field.reportCount; i++) {
          const bits = Math.max(1, field.reportSize);
          const mask = (1 << Math.min(bits, 31)) - 1;
          writeReportBits(out, field.bitOffset + i * field.reportSize, field.reportSize,
            controlValues[i] & mask);
        }
      } else {
        // Array controls store usage indices (or raw values) one per slot.
        for (let i = 0; i < field.reportCount; i++) {
          writeReportBits(out, field.bitOffset + i * field.reportSize, field.reportSize,
            controlValues[i] & 0xffff);
        }
      }
    }
    return out;
  }

  /**
   * Decode a report.
   * @param {number|Uint8Array|ArrayBuffer|ArrayBufferView|number[]} reportId
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} [input]
   * @param {{kind?: 'input'|'output'|'feature'}} [opts]
   */
  decode(reportId, input, opts = {}) {
    if (typeof reportId !== 'number') {
      opts = input ?? {};
      input = reportId;
      reportId = opts.reportId ?? 0;
    }
    const kind = opts.kind ?? 'input';
    const report = this.getReport(kind, reportId ?? 0);
    const bytes = toBytes(input);
    if (bytes.length < report.byteLength) {
      throw new WireFormatError(
        `HID ${kind} report ${reportId} needs ${report.byteLength} bytes (got ${bytes.length})`,
        { offset: bytes.length },
      );
    }
    const values = {};
    const decodedFields = [];
    for (const field of report.fields) {
      const controls = [];
      if (field.flags.variable) {
        for (let i = 0; i < field.reportCount; i++) {
          const raw = readReportBits(bytes, field.bitOffset + i * field.reportSize, field.reportSize);
          const value = field.logicalMin < 0
            ? signExtend(raw, Math.max(1, field.reportSize))
            : raw;
          controls.push(value);
          const usage = field.usages[Math.min(i, field.usages.length - 1)];
          if (!field.flags.constant && usage) values[hidUsageKey(usage)] = value;
        }
      } else {
        for (let i = 0; i < field.reportCount; i++) {
          controls.push(readReportBits(bytes, field.bitOffset + i * field.reportSize, field.reportSize));
        }
        if (!field.flags.constant && field.usages.length) {
          const key = hidUsageKey(field.usages[0]);
          values[key] = controls;
        }
      }
      decodedFields.push({
        kind: field.kind,
        usagePage: field.usagePage,
        usages: field.usages,
        values: controls,
        constant: field.flags.constant,
        variable: field.flags.variable,
        reportId: field.reportId,
      });
    }
    return { reportId: reportId ?? 0, kind, data: bytes.slice(0, report.byteLength), fields: decodedFields, values };
  }
}

// ---------------------------------------------------------------------------
// Usage pages, usages and names
// ---------------------------------------------------------------------------

export const HID_USAGE_PAGE = Object.freeze({
  GENERIC_DESKTOP: 0x01,
  SIMULATION: 0x02,
  VR: 0x03,
  SPORT: 0x04,
  GAME: 0x05,
  GENERIC_DEVICE: 0x06,
  KEYBOARD: 0x07,
  LED: 0x08,
  BUTTON: 0x09,
  ORDINAL: 0x0a,
  TELEPHONY: 0x0b,
  CONSUMER: 0x0c,
  DIGITIZER: 0x0d,
  PHYSICAL_INPUT: 0x0f,
  UNICODE: 0x10,
  ALPHANUMERIC: 0x14,
  MEDICAL: 0x40,
  MONITOR: 0x80,
  POWER: 0x84,
  BARCODE: 0x8c,
  SCALE: 0x8d,
  MAGNETIC_STRIPE: 0x8e,
  CAMERA: 0x90,
  ARCADE: 0x91,
  VENDOR: 0xff00,
});

/** HID main-item data flags used by input/output/feature items. */
export const HID_MAIN_FLAGS = Object.freeze({
  CONSTANT: 0x0001,
  VARIABLE: 0x0002,
  RELATIVE: 0x0004,
  WRAP: 0x0008,
  NONLINEAR: 0x0010,
  NO_PREFERRED: 0x0020,
  NULL_STATE: 0x0040,
  VOLATILE: 0x0080,
  BUFFERED_BYTES: 0x0100,
});

/**
 * Convert a flag object (camelCase or SCREAMING_SNAKE) or a numeric mask to
 * the main-item data value.
 *
 * @param {number|Record<string, boolean>} [flags]
 * @returns {number}
 */
export function hidMainFlags(flags = 0) {
  if (typeof flags === 'number') {
    if (!Number.isInteger(flags) || flags < 0 || flags > 0x1ff) {
      throw new WireFormatError(`HID main-item flags must be 0..0x1ff (got ${flags})`, {
        field: 'flags',
      });
    }
    return flags;
  }
  if (!flags || typeof flags !== 'object') {
    throw new WireFormatError('HID main-item flags must be a number or an object', {
      field: 'flags',
    });
  }
  let value = 0;
  for (const [name, enabled] of Object.entries(flags)) {
    if (!enabled) continue;
    const key = name.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase();
    const bit = HID_MAIN_FLAGS[key];
    if (bit === undefined) {
      throw new WireFormatError(`unknown HID main-item flag ${name}`, { field: 'flags' });
    }
    value |= bit;
  }
  return value;
}

/** Generic Desktop usages used by mice, keyboards and joysticks. */
export const HID_GENERIC_DESKTOP_USAGE = Object.freeze({
  POINTER: 0x01,
  MOUSE: 0x02,
  JOYSTICK: 0x04,
  GAMEPAD: 0x05,
  KEYBOARD: 0x06,
  KEYPAD: 0x07,
  MULTI_AXIS: 0x08,
  X: 0x30,
  Y: 0x31,
  Z: 0x32,
  RX: 0x33,
  RY: 0x34,
  RZ: 0x35,
  SLIDER: 0x36,
  DIAL: 0x37,
  WHEEL: 0x38,
  HAT_SWITCH: 0x39,
  COUNTED_BUFFER: 0x3a,
  BYTE_COUNT: 0x3b,
  MOTION_WAKEUP: 0x3c,
  START: 0x3d,
  SELECT: 0x3e,
  VX: 0x40,
  VY: 0x41,
  VZ: 0x42,
  VBRX: 0x43,
  VBRY: 0x44,
  VBRZ: 0x45,
  VNO: 0x46,
  FEATURE_NOTIFICATION: 0x47,
  RESOLUTION_MULTIPLIER: 0x48,
  SYSTEM_CONTROL: 0x80,
  SYSTEM_POWER_DOWN: 0x81,
  SYSTEM_SLEEP: 0x82,
  SYSTEM_WAKE_UP: 0x83,
  SYSTEM_CONTEXT_MENU: 0x84,
  SYSTEM_MAIN_MENU: 0x85,
  SYSTEM_APP_MENU: 0x86,
  SYSTEM_MENU_HELP: 0x87,
  SYSTEM_MENU_EXIT: 0x88,
  SYSTEM_MENU_SELECT: 0x89,
  SYSTEM_MENU_RIGHT: 0x8a,
  SYSTEM_MENU_LEFT: 0x8b,
  SYSTEM_MENU_UP: 0x8c,
  SYSTEM_MENU_DOWN: 0x8d,
});

/** HID keyboard/keypad usages (page 0x07). */
export const HID_KEYBOARD_USAGE = Object.freeze({
  LEFT_CONTROL: 0xe0,
  LEFT_SHIFT: 0xe1,
  LEFT_ALT: 0xe2,
  LEFT_GUI: 0xe3,
  RIGHT_CONTROL: 0xe4,
  RIGHT_SHIFT: 0xe5,
  RIGHT_ALT: 0xe6,
  RIGHT_GUI: 0xe7,
  A: 0x04, B: 0x05, C: 0x06, D: 0x07, E: 0x08, F: 0x09, G: 0x0a,
  H: 0x0b, I: 0x0c, J: 0x0d, K: 0x0e, L: 0x0f, M: 0x10, N: 0x11,
  O: 0x12, P: 0x13, Q: 0x14, R: 0x15, S: 0x16, T: 0x17, U: 0x18,
  V: 0x19, W: 0x1a, X: 0x1b, Y: 0x1c, Z: 0x1d,
  1: 0x1e, 2: 0x1f, 3: 0x20, 4: 0x21, 5: 0x22, 6: 0x23, 7: 0x24,
  8: 0x25, 9: 0x26, 0: 0x27,
  ENTER: 0x28,
  ESCAPE: 0x29,
  BACKSPACE: 0x2a,
  TAB: 0x2b,
  SPACE: 0x2c,
  MINUS: 0x2d,
  EQUAL: 0x2e,
  LEFT_BRACKET: 0x2f,
  RIGHT_BRACKET: 0x30,
  BACKSLASH: 0x31,
  NON_US_HASH: 0x32,
  SEMICOLON: 0x33,
  APOSTROPHE: 0x34,
  GRAVE: 0x35,
  COMMA: 0x36,
  PERIOD: 0x37,
  SLASH: 0x38,
  CAPS_LOCK: 0x39,
  F1: 0x3a, F2: 0x3b, F3: 0x3c, F4: 0x3d, F5: 0x3e, F6: 0x3f,
  F7: 0x40, F8: 0x41, F9: 0x42, F10: 0x43, F11: 0x44, F12: 0x45,
  PRINT_SCREEN: 0x46,
  SCROLL_LOCK: 0x47,
  PAUSE: 0x48,
  INSERT: 0x49,
  HOME: 0x4a,
  PAGE_UP: 0x4b,
  DELETE: 0x4c,
  END: 0x4d,
  PAGE_DOWN: 0x4e,
  RIGHT: 0x4f,
  LEFT: 0x50,
  DOWN: 0x51,
  UP: 0x52,
  NUM_LOCK: 0x53,
  KP_DIVIDE: 0x54,
  KP_MULTIPLY: 0x55,
  KP_MINUS: 0x56,
  KP_PLUS: 0x57,
  KP_ENTER: 0x58,
  KP_1: 0x59, KP_2: 0x5a, KP_3: 0x5b, KP_4: 0x5c, KP_5: 0x5d,
  KP_6: 0x5e, KP_7: 0x5f, KP_8: 0x60, KP_9: 0x61, KP_0: 0x62,
  KP_PERIOD: 0x63,
  NON_US_BACKSLASH: 0x64,
  APPLICATION: 0x65,
  POWER: 0x66,
  KP_EQUAL: 0x67,
  F13: 0x68, F14: 0x69, F15: 0x6a, F16: 0x6b, F17: 0x6c, F18: 0x6d,
  F19: 0x6e, F20: 0x6f, F21: 0x70, F22: 0x71, F23: 0x72, F24: 0x73,
  EXECUTE: 0x74,
  HELP: 0x75,
  MENU: 0x76,
  SELECT: 0x77,
  STOP: 0x78,
  AGAIN: 0x79,
  UNDO: 0x7a,
  CUT: 0x7b,
  COPY: 0x7c,
  PASTE: 0x7d,
  FIND: 0x7e,
  MUTE: 0x7f,
  VOLUME_UP: 0x80,
  VOLUME_DOWN: 0x81,
  LOCKING_CAPS_LOCK: 0x82,
  LOCKING_NUM_LOCK: 0x83,
  LOCKING_SCROLL_LOCK: 0x84,
  KP_COMMA: 0x85,
  KP_EQUAL_AS400: 0x86,
  INTERNATIONAL1: 0x87,
  INTERNATIONAL2: 0x88,
  INTERNATIONAL3: 0x89,
  INTERNATIONAL4: 0x8a,
  INTERNATIONAL5: 0x8b,
  INTERNATIONAL6: 0x8c,
  INTERNATIONAL7: 0x8d,
  INTERNATIONAL8: 0x8e,
  INTERNATIONAL9: 0x8f,
  LANG1: 0x90, LANG2: 0x91, LANG3: 0x92, LANG4: 0x93, LANG5: 0x94,
  LANG6: 0x95, LANG7: 0x96, LANG8: 0x97, LANG9: 0x98,
  ALT_ERASE: 0x99,
  SYSREQ: 0x9a,
  CANCEL: 0x9b,
  CLEAR: 0x9c,
  PRIOR: 0x9d,
  RETURN: 0x9e,
  SEPARATOR: 0x9f,
  OUT: 0xa0,
  OPER: 0xa1,
  CLEAR_AGAIN: 0xa2,
  CRSEL: 0xa3,
  EXSEL: 0xa4,
});

/** LED usages (page 0x08); the bit position is `usage - 1`. */
export const HID_LED_USAGE = Object.freeze({
  NUM_LOCK: 0x01,
  CAPS_LOCK: 0x02,
  SCROLL_LOCK: 0x03,
  COMPOSE: 0x04,
  KANA: 0x05,
});

/** Boot-keyboard LED bitmap bits in the one-byte output report. */
export const HID_KEYBOARD_LED = Object.freeze({
  NUM_LOCK: 0x01,
  CAPS_LOCK: 0x02,
  SCROLL_LOCK: 0x04,
  COMPOSE: 0x08,
  KANA: 0x10,
});

/** Consumer-page usages used by media keys. */
export const HID_CONSUMER_USAGE = Object.freeze({
  CONSUMER_CONTROL: 0x01,
  POWER: 0x30,
  SLEEP: 0x32,
  MENU: 0x40,
  MENU_PICK: 0x41,
  MENU_UP: 0x42,
  MENU_DOWN: 0x43,
  MENU_LEFT: 0x44,
  MENU_RIGHT: 0x45,
  VOLUME_INCREMENT: 0xe9,
  VOLUME_DECREMENT: 0xea,
  MUTE: 0xe2,
  PLAY: 0xb0,
  PAUSE: 0xb1,
  RECORD: 0xb2,
  FAST_FORWARD: 0xb3,
  REWIND: 0xb4,
  SCAN_NEXT_TRACK: 0xb5,
  SCAN_PREVIOUS_TRACK: 0xb6,
  STOP: 0xb7,
  EJECT: 0xb8,
  PLAY_PAUSE: 0xcd,
  MUTE_MICROPHONE: 0xd7,
});

function reverseUsageTable(table) {
  const names = {};
  for (const [name, id] of Object.entries(table)) {
    if (!(id in names)) names[id] = name;
  }
  return Object.freeze(names);
}

export const HID_GENERIC_DESKTOP_USAGE_NAMES = reverseUsageTable(HID_GENERIC_DESKTOP_USAGE);
export const HID_KEYBOARD_USAGE_NAMES = reverseUsageTable(HID_KEYBOARD_USAGE);
export const HID_LED_USAGE_NAMES = reverseUsageTable(HID_LED_USAGE);
export const HID_CONSUMER_USAGE_NAMES = reverseUsageTable(HID_CONSUMER_USAGE);

const USAGE_NAME_TABLES = new Map([
  [HID_USAGE_PAGE.GENERIC_DESKTOP, HID_GENERIC_DESKTOP_USAGE_NAMES],
  [HID_USAGE_PAGE.KEYBOARD, HID_KEYBOARD_USAGE_NAMES],
  [HID_USAGE_PAGE.LED, HID_LED_USAGE_NAMES],
  [HID_USAGE_PAGE.CONSUMER, HID_CONSUMER_USAGE_NAMES],
]);

/**
 * Look up a usage name. Returns `undefined` for a usage this module does not
 * have a curated name for; callers that need a printable label can use
 * `hidUsageLabel`.
 *
 * @param {number|{page: number, id: number}} page
 * @param {number} [id]
 * @returns {string|undefined}
 */
export function hidUsageName(page, id) {
  if (page && typeof page === 'object') {
    id = page.id;
    page = page.page;
  }
  const table = USAGE_NAME_TABLES.get(page);
  return table ? table[id] : undefined;
}

/** @param {number|{page: number, id: number}} page @param {number} [id] */
export function hidUsageLabel(page, id) {
  if (page && typeof page === 'object') {
    id = page.id;
    page = page.page;
  }
  return hidUsageName(page, id)
    ?? `page-0x${Number(page).toString(16)}-usage-0x${Number(id).toString(16)}`;
}

const KEYBOARD_ALIASES = Object.freeze({
  CTRL: 'LEFT_CONTROL',
  CONTROL: 'LEFT_CONTROL',
  LCTRL: 'LEFT_CONTROL',
  RCTRL: 'RIGHT_CONTROL',
  SHIFT: 'LEFT_SHIFT',
  LSHIFT: 'LEFT_SHIFT',
  RSHIFT: 'RIGHT_SHIFT',
  ALT: 'LEFT_ALT',
  LALT: 'LEFT_ALT',
  RALT: 'RIGHT_ALT',
  META: 'LEFT_GUI',
  SUPER: 'LEFT_GUI',
  WIN: 'LEFT_GUI',
  COMMAND: 'LEFT_GUI',
  ESC: 'ESCAPE',
  RETURN: 'ENTER',
  DEL: 'DELETE',
  INS: 'INSERT',
  PGUP: 'PAGE_UP',
  PGDN: 'PAGE_DOWN',
  SPACEBAR: 'SPACE',
  PERIOD_KEY: 'PERIOD',
  DOT: 'PERIOD',
  MINUS_KEY: 'MINUS',
});

function normalizeUsageName(value) {
  if (value === ' ') return 'SPACE';
  let name = String(value).trim().replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  name = name.toUpperCase().replace(/[\s-]+/g, '_');
  if (name.startsWith('KEY_')) name = name.slice(4);
  return name;
}

/**
 * Resolve a keyboard usage from a numeric usage ID, a name (`"a"`, `"ENTER"`,
 * `"LEFT_SHIFT"`) or an object with `id`/`name`.
 *
 * @param {number|string|{id?: number, name?: string}} value
 * @returns {number}
 */
export function hidKeyboardUsage(value) {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
      throw new WireFormatError(`keyboard usage must be 0..0xffff (got ${value})`, {
        field: 'usage',
      });
    }
    return value;
  }
  if (typeof value === 'string') {
    const name = normalizeUsageName(value);
    const id = HID_KEYBOARD_USAGE[KEYBOARD_ALIASES[name]]
      ?? HID_KEYBOARD_USAGE[name]
      ?? (name.length === 1 ? HID_KEYBOARD_USAGE[name] : undefined);
    if (id === undefined) {
      throw new WireFormatError(`unknown keyboard usage ${JSON.stringify(value)}`, {
        field: 'usage',
      });
    }
    return id;
  }
  if (value && typeof value === 'object') {
    if (typeof value.id === 'number') return hidKeyboardUsage(value.id);
    if (typeof value.name === 'string') return hidKeyboardUsage(value.name);
  }
  throw new WireFormatError('keyboard usage must be a number, name or {id,name} object', {
    field: 'usage',
  });
}

/**
 * Turn a modifier description into the boot-keyboard modifier byte.
 * Accepts a numeric mask, an array of usage names/IDs, or an object such as
 * `{leftShift: true, rightControl: true}`.
 *
 * @param {number|string[]|Record<string, boolean>} [value]
 * @returns {number}
 */
export function hidKeyboardModifierBits(value = 0) {
  if (value == null) return 0;
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0 || value > 0xff) {
      throw new WireFormatError(`modifier mask must be 0..0xff (got ${value})`, {
        field: 'modifiers',
      });
    }
    return value;
  }
  let bits = 0;
  const add = (entry) => {
    const usage = hidKeyboardUsage(entry);
    if (usage < 0xe0 || usage > 0xe7) {
      throw new WireFormatError(`usage 0x${usage.toString(16)} is not a keyboard modifier`, {
        field: 'modifiers',
      });
    }
    bits |= 1 << (usage - 0xe0);
  };
  if (Array.isArray(value)) {
    for (const entry of value) add(entry);
    return bits;
  }
  if (typeof value === 'object') {
    for (const [name, enabled] of Object.entries(value)) {
      if (enabled) add(name);
    }
    return bits;
  }
  throw new WireFormatError('modifiers must be a mask, an array or an object', {
    field: 'modifiers',
  });
}

// ---------------------------------------------------------------------------
// Boot-protocol keyboard and mouse
// ---------------------------------------------------------------------------

/** Boot-protocol mouse report descriptor from the HID 1.11 specification. */
export const HID_BOOT_MOUSE_DESCRIPTOR = new Uint8Array([
  0x05, 0x01, 0x09, 0x02, 0xa1, 0x01, 0x09, 0x01,
  0xa1, 0x00, 0x05, 0x09, 0x19, 0x01, 0x29, 0x03,
  0x15, 0x00, 0x25, 0x01, 0x95, 0x03, 0x75, 0x01,
  0x81, 0x02, 0x95, 0x01, 0x75, 0x05, 0x81, 0x01,
  0x05, 0x01, 0x09, 0x30, 0x09, 0x31, 0x15, 0x81,
  0x25, 0x7f, 0x75, 0x08, 0x95, 0x02, 0x81, 0x06,
  0xc0, 0xc0,
]);

/** Boot-protocol keyboard report descriptor from the HID 1.11 specification. */
export const HID_BOOT_KEYBOARD_DESCRIPTOR = new Uint8Array([
  0x05, 0x01, 0x09, 0x06, 0xa1, 0x01, 0x05, 0x07,
  0x19, 0xe0, 0x29, 0xe7, 0x15, 0x00, 0x25, 0x01,
  0x75, 0x01, 0x95, 0x08, 0x81, 0x02, 0x95, 0x01,
  0x75, 0x08, 0x81, 0x01, 0x95, 0x05, 0x75, 0x01,
  0x05, 0x08, 0x19, 0x01, 0x29, 0x05, 0x91, 0x02,
  0x95, 0x01, 0x75, 0x03, 0x91, 0x01, 0x95, 0x06,
  0x75, 0x08, 0x15, 0x00, 0x25, 0x65, 0x05, 0x07,
  0x19, 0x00, 0x29, 0x65, 0x81, 0x00, 0xc0,
]);

/**
 * Convenience wrapper for mouse reports: buttons 0..2, X and Y.
 *
 * @param {{buttons?: number, x?: number, y?: number}} report
 * @returns {Uint8Array}
 */
export function encodeBootMouseReport(report = {}) {
  const codec = new HidReportCodec(HID_BOOT_MOUSE_DESCRIPTOR);
  return codec.encode(0, {
    '1:48': report.x ?? 0,
    '1:49': report.y ?? 0,
    1: report.buttons ?? 0,
    2: (report.buttons ?? 0) >> 1,
    3: (report.buttons ?? 0) >> 2,
  });
}

/** @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input */
export function decodeBootMouseReport(input) {
  const codec = new HidReportCodec(HID_BOOT_MOUSE_DESCRIPTOR);
  const decoded = codec.decode(0, input);
  const buttons = [1, 2, 3].reduce(
    (value, usage) => value | ((decoded.values[`9:${usage}`] ? 1 : 0) << (usage - 1)),
    0,
  );
  return {
    buttons,
    x: decoded.values['1:48'] ?? 0,
    y: decoded.values['1:49'] ?? 0,
    raw: decoded,
  };
}

/**
 * Encode an 8-byte boot keyboard report: modifier byte, reserved byte and six
 * key slots. Names are accepted anywhere a usage ID is accepted.
 *
 * @param {{modifiers?: number|string[]|Record<string, boolean>,
 *          modifier?: number, keys?: Array<number|string>,
 *          keycodes?: Array<number|string>}} [report]
 * @returns {Uint8Array}
 */
export function encodeBootKeyboardReport(report = {}) {
  const modifiers = hidKeyboardModifierBits(report.modifiers ?? report.modifier ?? 0);
  const keys = report.keys ?? report.keycodes ?? [];
  if (!Array.isArray(keys)) {
    throw new WireFormatError('keyboard keys must be an array', { field: 'keys' });
  }
  if (keys.length > 6) {
    throw new WireFormatError(
      `a boot keyboard report carries at most 6 keys (got ${keys.length})`,
      { field: 'keys' },
    );
  }
  const out = new Uint8Array(8);
  out[0] = modifiers;
  for (let i = 0; i < keys.length; i++) {
    const usage = hidKeyboardUsage(keys[i]);
    if (usage > 0xff) {
      throw new WireFormatError(
        `boot keyboard key usage must fit in one byte (got 0x${usage.toString(16)})`,
        { field: 'keys', offset: i },
      );
    }
    out[2 + i] = usage;
  }
  return out;
}

/**
 * Decode an 8-byte boot keyboard report. `keys` excludes the reserved value 0
 * and the three error usages (1..3); those are reported by `rollover`,
 * `postFail` and `error`.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 */
export function decodeBootKeyboardReport(input) {
  const bytes = toBytes(input);
  if (bytes.length < 8) {
    throw new WireFormatError(`boot keyboard report needs 8 bytes (got ${bytes.length})`, {
      offset: bytes.length,
    });
  }
  const modifiers = bytes[0];
  const keycodes = [...bytes.subarray(2, 8)];
  const keys = keycodes.filter((usage) => usage >= 0x04);
  return {
    modifiers,
    keycodes,
    keys,
    rollover: keycodes.includes(0x01),
    postFail: keycodes.includes(0x02),
    error: keycodes.includes(0x03),
    leftControl: (modifiers & 0x01) !== 0,
    leftShift: (modifiers & 0x02) !== 0,
    leftAlt: (modifiers & 0x04) !== 0,
    leftGui: (modifiers & 0x08) !== 0,
    rightControl: (modifiers & 0x10) !== 0,
    rightShift: (modifiers & 0x20) !== 0,
    rightAlt: (modifiers & 0x40) !== 0,
    rightGui: (modifiers & 0x80) !== 0,
  };
}

/**
 * Encode the one-byte boot keyboard LED output report. Accepts a bitmap, an
 * array of LED names/usages, or an object such as `{capsLock: true}`.
 *
 * @param {number|string[]|Record<string, boolean>} [leds]
 * @returns {Uint8Array}
 */
export function encodeBootKeyboardLeds(leds = 0) {
  if (typeof leds === 'number') {
    if (!Number.isInteger(leds) || leds < 0 || leds > 0x1f) {
      throw new WireFormatError(`LED bitmap must be 0..0x1f (got ${leds})`, { field: 'leds' });
    }
    return Uint8Array.of(leds);
  }
  let bits = 0;
  const add = (entry) => {
    let usage;
    if (typeof entry === 'number') usage = entry;
    else {
      const name = normalizeUsageName(entry);
      usage = HID_LED_USAGE[name] ?? HID_LED_USAGE[`${name}_LOCK`];
    }
    if (usage === undefined || usage < 1 || usage > 5) {
      throw new WireFormatError(`unknown keyboard LED ${JSON.stringify(entry)}`, {
        field: 'leds',
      });
    }
    bits |= 1 << (usage - 1);
  };
  if (Array.isArray(leds)) {
    for (const entry of leds) add(entry);
    return Uint8Array.of(bits);
  }
  if (leds && typeof leds === 'object') {
    for (const [name, enabled] of Object.entries(leds)) {
      if (enabled) add(name);
    }
    return Uint8Array.of(bits);
  }
  throw new WireFormatError('LEDs must be a bitmap, an array or an object', { field: 'leds' });
}

/**
 * Decode the one-byte boot keyboard LED output report.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 */
export function decodeBootKeyboardLeds(input) {
  const bytes = toBytes(input);
  if (bytes.length < 1) {
    throw new WireFormatError('a boot keyboard LED report needs one byte', { offset: 0 });
  }
  const bits = bytes[0] & 0x1f;
  return {
    bits,
    numLock: (bits & HID_KEYBOARD_LED.NUM_LOCK) !== 0,
    capsLock: (bits & HID_KEYBOARD_LED.CAPS_LOCK) !== 0,
    scrollLock: (bits & HID_KEYBOARD_LED.SCROLL_LOCK) !== 0,
    compose: (bits & HID_KEYBOARD_LED.COMPOSE) !== 0,
    kana: (bits & HID_KEYBOARD_LED.KANA) !== 0,
  };
}

// ---------------------------------------------------------------------------
// Keyboard state machine
// ---------------------------------------------------------------------------

/**
 * Boot-protocol keyboard state: held keys, modifier bits and LED state.
 *
 * The class keeps every held key so releasing one key after a six-key overflow
 * leaves the remaining keys pressed. `keyDown`/`keyUp` return the new report
 * when the state changed and `null` when it did not. With
 * `opts.reportId != null` the report is prefixed with that report ID, which is
 * what a report-protocol keyboard expects.
 */
export class HidKeyboardState {
  /**
   * @param {{
   *   protocol?: 'boot'|'report'|0|1,
   *   reportId?: number,
   *   leds?: number,
   *   onReport?: (report: Uint8Array, state: Record<string, any>) => void,
   * }} [opts]
   */
  constructor(opts = {}) {
    this.protocol = 'boot';
    this.reportId = opts.reportId ?? null;
    if (opts.reportId !== undefined && opts.reportId !== null) {
      if (!Number.isInteger(opts.reportId) || opts.reportId < 0 || opts.reportId > 0xff) {
        throw new WireFormatError(`report ID must be 0..0xff (got ${opts.reportId})`, {
          field: 'reportId',
        });
      }
    }
    this.leds = opts.leds ?? 0;
    this.onReport = opts.onReport ?? null;
    this.held = [];
    this.modifiers = 0;
    this.lastReport = null;
    if (opts.protocol !== undefined) this.setProtocol(opts.protocol);
  }

  /** @param {'boot'|'report'|0|1} protocol */
  setProtocol(protocol) {
    if (protocol === 'boot' || protocol === 0) this.protocol = 'boot';
    else if (protocol === 'report' || protocol === 1) this.protocol = 'report';
    else {
      throw new WireFormatError(`unknown keyboard protocol ${JSON.stringify(protocol)}`, {
        field: 'protocol',
      });
    }
    return this;
  }

  /** @returns {boolean} */
  get rollover() {
    return this.held.length > 6;
  }

  /** @param {number|string|{id?: number, name?: string}} key */
  isDown(key) {
    const usage = hidKeyboardUsage(key);
    if (usage >= 0xe0 && usage <= 0xe7) {
      return (this.modifiers & (1 << (usage - 0xe0))) !== 0;
    }
    return this.held.includes(usage);
  }

  /**
   * @param {number|string|{id?: number, name?: string}} key
   * @returns {Uint8Array|null} the new report, or null when nothing changed
   */
  keyDown(key) {
    if (!this._apply(key, true)) return null;
    return this.emit();
  }

  /**
   * @param {number|string|{id?: number, name?: string}} key
   * @returns {Uint8Array|null} the new report, or null when nothing changed
   */
  keyUp(key) {
    if (!this._apply(key, false)) return null;
    return this.emit();
  }

  /**
   * Press and release one key. Returns both reports for a fresh press, or
   * null when the key is already held.
   *
   * @param {number|string|{id?: number, name?: string}} key
   * @returns {{down: Uint8Array, up: Uint8Array}|null}
   */
  press(key) {
    if (this.isDown(key)) return null;
    const down = this.keyDown(key);
    const up = this.keyUp(key);
    return down && up ? { down, up } : null;
  }

  /** @param {number|string|{id?: number, name?: string}} key @param {boolean} down */
  _apply(key, down) {
    const usage = hidKeyboardUsage(key);
    if (usage >= 0xe0 && usage <= 0xe7) {
      const bit = 1 << (usage - 0xe0);
      const before = this.modifiers;
      if (down) this.modifiers |= bit;
      else this.modifiers &= ~bit;
      return this.modifiers !== before;
    }
    const index = this.held.indexOf(usage);
    if (down) {
      if (index !== -1) return false;
      this.held.push(usage);
      return true;
    }
    if (index === -1) return false;
    this.held.splice(index, 1);
    return true;
  }

  /**
   * Build the current report without emitting it.
   * @returns {Uint8Array}
   */
  report() {
    const keys = new Uint8Array(6);
    if (this.rollover) {
      keys.fill(0x01);
    } else {
      for (let i = 0; i < this.held.length; i++) keys[i] = this.held[i];
    }
    if (this.reportId !== null) {
      return Uint8Array.of(this.reportId, this.modifiers, 0, ...keys);
    }
    return Uint8Array.of(this.modifiers, 0, ...keys);
  }

  /** Build the report and invoke `onReport` when configured. */
  emit() {
    const report = this.report();
    this.lastReport = report;
    this.onReport?.(report, this.snapshot());
    return report;
  }

  /** @returns {Record<string, any>} */
  snapshot() {
    return {
      protocol: this.protocol,
      reportId: this.reportId,
      modifiers: this.modifiers,
      keys: this.held.slice(0, 6),
      held: this.held.slice(),
      leds: this.leds,
      rollover: this.rollover,
    };
  }

  /**
   * Apply a one-byte LED output report.
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]|number} input
   */
  handleOutput(input) {
    const bits = typeof input === 'number' ? input & 0x1f : decodeBootKeyboardLeds(input).bits;
    const changed = bits !== this.leds;
    this.leds = bits;
    return { ...decodeBootKeyboardLeds(Uint8Array.of(bits)), changed };
  }

  /** Clear held keys and modifiers; option keeps the LED state. */
  reset(opts = {}) {
    this.held = [];
    this.modifiers = 0;
    this.lastReport = null;
    if (!opts.keepLeds) this.leds = 0;
    return this;
  }
}

// ---------------------------------------------------------------------------
// Report descriptor builder
// ---------------------------------------------------------------------------

function hidItemData(value, signed) {
  if (!Number.isInteger(value)) {
    throw new WireFormatError(`HID item data must be an integer (got ${value})`, {
      field: 'item',
    });
  }
  if (value < 0) {
    if (value >= -0x80) return [value & 0xff];
    if (value >= -0x8000) return [value & 0xff, (value >> 8) & 0xff];
    if (value >= -0x80000000) {
      return [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >> 24) & 0xff];
    }
    throw new WireFormatError(`HID item value is out of range (got ${value})`, { field: 'item' });
  }
  if (value <= (signed ? 0x7f : 0xff)) return [value];
  if (value <= (signed ? 0x7fff : 0xffff)) return [value & 0xff, (value >> 8) & 0xff];
  if (value <= 0xffffffff) {
    return [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >> 24) & 0xff];
  }
  throw new WireFormatError(`HID item value is out of range (got ${value})`, { field: 'item' });
}

/**
 * Encode one HID short item. `value === undefined` emits a zero-length item
 * (used by Push, Pop and End Collection); an explicit 0 emits one zero byte.
 *
 * @param {'main'|'global'|'local'} type
 * @param {number} tag 4-bit tag
 * @param {number} [value]
 * @param {{signed?: boolean}} [opts]
 * @returns {Uint8Array}
 */
export function encodeHidItem(type, tag, value, opts = {}) {
  const typeBits = HID_ITEM_TYPE_BITS[type];
  if (typeBits === undefined) {
    throw new WireFormatError(`unknown HID item type ${JSON.stringify(type)}`, { field: 'type' });
  }
  if (!Number.isInteger(tag) || tag < 0 || tag > 0x0f) {
    throw new WireFormatError(`HID item tag must be 0..15 (got ${tag})`, { field: 'tag' });
  }
  const data = value === undefined || value === null ? [] : hidItemData(value, opts.signed ?? false);
  const sizeCode = data.length === 4 ? 3 : data.length;
  return Uint8Array.of((typeBits << 2) | (tag << 4) | sizeCode, ...data);
}

/**
 * Build a HID report descriptor item by item.
 *
 * ```js
 * new HidDescriptorBuilder()
 *   .usagePage(HID_USAGE_PAGE.GENERIC_DESKTOP)
 *   .usage(HID_GENERIC_DESKTOP_USAGE.KEYBOARD)
 *   .collection(1)
 *   ...
 *   .endCollection()
 *   .build();
 * ```
 */
export class HidDescriptorBuilder {
  constructor() {
    /** @type {number[]} */
    this.bytes = [];
    this.collectionDepth = 0;
  }

  /**
   * Append a raw item.
   * @param {'main'|'global'|'local'} type
   * @param {number} tag
   * @param {number} [value]
   * @param {{signed?: boolean}} [opts]
   */
  item(type, tag, value, opts = {}) {
    const encoded = encodeHidItem(type, tag, value, opts);
    for (const byte of encoded) this.bytes.push(byte);
    return this;
  }

  /** @param {number} page */
  usagePage(page) {
    return this.item('global', 0x0, page);
  }

  /**
   * @param {number} id
   * @param {number} [page] when present, emit a 4-byte extended usage
   */
  usage(id, page) {
    if (page === undefined) return this.item('local', 0x0, id);
    if (!Number.isInteger(page) || page < 0 || page > 0xffff) {
      throw new WireFormatError(`usage page must be 0..0xffff (got ${page})`, { field: 'page' });
    }
    return this.item('local', 0x0, ((page * 0x10000) + id) >>> 0);
  }

  /** @param {number} id @param {number} [page] */
  usageMinimum(id, page) {
    if (page === undefined) return this.item('local', 0x1, id);
    return this.item('local', 0x1, ((page * 0x10000) + id) >>> 0);
  }

  /** @param {number} id @param {number} [page] */
  usageMaximum(id, page) {
    if (page === undefined) return this.item('local', 0x2, id);
    return this.item('local', 0x2, ((page * 0x10000) + id) >>> 0);
  }

  /** @param {number} value */
  logicalMinimum(value) {
    return this.item('global', 0x1, value, { signed: true });
  }

  /** @param {number} value */
  logicalMaximum(value) {
    return this.item('global', 0x2, value, { signed: true });
  }

  /** @param {number} value */
  physicalMinimum(value) {
    return this.item('global', 0x3, value, { signed: true });
  }

  /** @param {number} value */
  physicalMaximum(value) {
    return this.item('global', 0x4, value, { signed: true });
  }

  /** @param {number} value */
  unitExponent(value) {
    return this.item('global', 0x5, value, { signed: true });
  }

  /** @param {number} value */
  unit(value) {
    return this.item('global', 0x6, value);
  }

  /** @param {number} value */
  reportSize(value) {
    return this.item('global', 0x7, value);
  }

  /** @param {number} value */
  reportId(value) {
    return this.item('global', 0x8, value);
  }

  /** @param {number} value */
  reportCount(value) {
    return this.item('global', 0x9, value);
  }

  push() {
    return this.item('global', 0xa);
  }

  pop() {
    return this.item('global', 0xb);
  }

  /** @param {number} [type] collection type, default Application (1) */
  collection(type = 0x01) {
    this.collectionDepth++;
    return this.item('main', 0xa, type);
  }

  endCollection() {
    if (this.collectionDepth === 0) {
      throw new WireFormatError('HID endCollection without an open collection');
    }
    this.collectionDepth--;
    return this.item('main', 0xc);
  }

  /** @param {number|Record<string, boolean>} [flags] */
  input(flags = 0) {
    return this.item('main', 0x8, hidMainFlags(flags));
  }

  /** @param {number|Record<string, boolean>} [flags] */
  output(flags = 0) {
    return this.item('main', 0x9, hidMainFlags(flags));
  }

  /** @param {number|Record<string, boolean>} [flags] */
  feature(flags = 0) {
    return this.item('main', 0xb, hidMainFlags(flags));
  }

  /** @returns {Uint8Array} */
  build() {
    if (this.collectionDepth !== 0) {
      throw new WireFormatError(
        `HID descriptor has ${this.collectionDepth} unterminated collection(s)`,
      );
    }
    return Uint8Array.from(this.bytes);
  }
}

/**
 * Encode a descriptor from a builder or an array of `{type, tag, value}` items.
 * Byte input is validated through the parser and returned as a copy.
 *
 * @param {HidDescriptorBuilder|Array<Record<string, any>>|Uint8Array|number[]} items
 * @returns {Uint8Array}
 */
export function encodeHidReportDescriptor(items) {
  if (items instanceof HidDescriptorBuilder) return items.build();
  if (Array.isArray(items)) {
    const builder = new HidDescriptorBuilder();
    for (const item of items) {
      if (!item || typeof item !== 'object') {
        throw new WireFormatError('HID descriptor items must be objects', { field: 'items' });
      }
      builder.item(item.type, item.tag, item.value ?? item.data, { signed: item.signed });
    }
    return builder.build();
  }
  const bytes = toBytes(items);
  parseHidReportDescriptor(bytes);
  return bytes.slice();
}
