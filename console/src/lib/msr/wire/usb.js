/**
 * USB 2.x/3.x wire codecs and device models.
 *
 * The module covers the protocol layers that can be modelled without controller
 * hardware or electrical simulation:
 *
 *   - token, data and handshake packets with the USB CRC-5 and CRC-16;
 *   - standard descriptors (device, configuration, interface, endpoint, HID,
 *     BOS, device qualifier, SuperSpeed endpoint companion) with an exact
 *     encoder and a validating parser;
 *   - control-transfer setup packets and standard/class request decoding;
 *   - HID report descriptors and an LSB-first report codec;
 *   - Bulk-Only Transport (CBW/CSW) with a small SCSI disk model;
 *   - CDC ACM line coding, control requests and serial-state notifications;
 *   - USB Power Delivery headers, PDO/RDO objects, messages and CRC-32.
 *
 * All multi-byte descriptor and protocol fields use little-endian order, as
 * the USB specifications require. Malformed input raises `WireFormatError` or
 * `WireProtocolError`; unsupported semantic variants raise
 * `WireUnsupportedError` instead of producing a zero-filled object.
 */

import { concatBytes, toBytes } from '../stdlib/bytes.js';
import { crc5Usb, crc16Usb, crc32IsoHdlc } from './crc.js';
import { WireFormatError, WireProtocolError, WireUnsupportedError } from '../errors.js';

// ---------------------------------------------------------------------------
// Packet identifiers
// ---------------------------------------------------------------------------

/** USB packet identifiers (`PID`, low nibble) and their complemented byte. */
export const USB_PID = Object.freeze({
  OUT: 0xe1,
  IN: 0x69,
  SOF: 0xa5,
  SETUP: 0x2d,
  DATA0: 0xc3,
  DATA1: 0x4b,
  DATA2: 0x87,
  MDATA: 0x0f,
  ACK: 0xd2,
  NAK: 0x5a,
  STALL: 0x1e,
  NYET: 0x96,
  PRE: 0x3c,
  ERR: 0x3c,
  SPLIT: 0x78,
  PING: 0xb4,
  EXT: 0xf0,
});

const PID_NAMES = new Map();
for (const [name, pid] of Object.entries(USB_PID)) {
  if (!PID_NAMES.has(pid)) PID_NAMES.set(pid, name);
}
PID_NAMES.set(USB_PID.ERR, 'PRE/ERR');

const TOKEN_PIDS = new Set([USB_PID.OUT, USB_PID.IN, USB_PID.SOF, USB_PID.SETUP, USB_PID.PING]);
const HANDSHAKE_PIDS = new Set([
  USB_PID.ACK,
  USB_PID.NAK,
  USB_PID.STALL,
  USB_PID.NYET,
  USB_PID.PRE,
]);
const DATA_PIDS = new Set([USB_PID.DATA0, USB_PID.DATA1, USB_PID.DATA2, USB_PID.MDATA]);

/** @param {number} pid @returns {string} */
export function usbPidName(pid) {
  return PID_NAMES.get(pid & 0xff) ?? `PID 0x${(pid & 0xff).toString(16).padStart(2, '0')}`;
}

/**
 * Validate the duplicated PID nibbles.
 * @param {number} pid
 * @returns {boolean}
 */
export function usbPidIsValid(pid) {
  return ((pid & 0x0f) ^ ((pid >> 4) & 0x0f)) === 0x0f;
}

// ---------------------------------------------------------------------------
// Bit helpers (USB transmits every field least-significant bit first)
// ---------------------------------------------------------------------------

/** @param {number[]|Uint8Array} bits @param {number} index @param {number} count */
function readLsbBits(bits, index, count) {
  let value = 0;
  for (let i = 0; i < count; i++) value |= (bits[index + i] & 1) << i;
  return value;
}

/** @param {number[]|Uint8Array} bytes @returns {number[]} */
function bytesToMpbBits(bytes) {
  const bits = [];
  for (const byte of bytes) {
    for (let bit = 0; bit < 8; bit++) bits.push((byte >> bit) & 1);
  }
  return bits;
}

/** @param {number[]} bits @returns {Uint8Array} */
function bitsToBytesLsb(bits) {
  const out = new Uint8Array(Math.ceil(bits.length / 8));
  for (let i = 0; i < bits.length; i++) {
    out[i >> 3] |= (bits[i] & 1) << (i & 7);
  }
  return out;
}

/**
 * CRC-5 over a bit sequence in transmission order (used by token packets).
 * The implementation is the reflected CRC-5/USB engine: polynomial 0x05,
 * initial value 0x1f and final XOR 0x1f.
 *
 * @param {number[]|Uint8Array} bits
 * @returns {number}
 */
export function usbCrc5Bits(bits) {
  let crc = 0x1f;
  for (const raw of bits) {
    crc ^= raw & 1;
    if (crc & 1) crc = (crc >>> 1) ^ 0x14;
    else crc >>>= 1;
  }
  return (crc ^ 0x1f) & 0x1f;
}

/** @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} data */
export function usbCrc16(data) {
  return crc16Usb(data);
}

// ---------------------------------------------------------------------------
// Token, data and handshake packets
// ---------------------------------------------------------------------------

/**
 * Encode a token packet (3 bytes: PID, 11-bit payload, CRC-5).
 *
 * OUT/IN/SETUP/PING carry a 7-bit address and a 4-bit endpoint; SOF carries an
 * 11-bit frame number.
 *
 * @param {{pid: number, address?: number, endpoint?: number, frame?: number}} token
 * @returns {Uint8Array}
 */
export function encodeUsbTokenPacket(token) {
  const pid = token.pid;
  if (!Number.isInteger(pid) || pid < 0 || pid > 0xff) {
    throw new RangeError(`USB PID must be a byte (got ${pid})`);
  }
  if (!usbPidIsValid(pid)) {
    throw new WireFormatError(`USB PID 0x${pid.toString(16)} has an invalid complement nibble`, {
      field: 'pid',
    });
  }
  if (!TOKEN_PIDS.has(pid)) {
    throw new WireFormatError(`${usbPidName(pid)} is not a token packet PID`, { field: 'pid' });
  }

  let payload;
  if (pid === USB_PID.SOF) {
    const frame = token.frame ?? 0;
    if (!Number.isInteger(frame) || frame < 0 || frame > 0x7ff) {
      throw new WireFormatError(`SOF frame number must be 0..0x7ff (got ${frame})`, {
        field: 'frame',
      });
    }
    payload = frame & 0x7ff;
  } else {
    const address = token.address ?? 0;
    const endpoint = token.endpoint ?? 0;
    if (!Number.isInteger(address) || address < 0 || address > 0x7f) {
      throw new WireFormatError(`USB address must be 0..0x7f (got ${address})`, {
        field: 'address',
      });
    }
    if (!Number.isInteger(endpoint) || endpoint < 0 || endpoint > 0x0f) {
      throw new WireFormatError(`USB endpoint must be 0..0x0f (got ${endpoint})`, {
        field: 'endpoint',
      });
    }
    payload = (endpoint << 7) | address;
  }

  const bits = [];
  for (let i = 0; i < 11; i++) bits.push((payload >> i) & 1);
  const crc = usbCrc5Bits(bits);
  const all = [];
  for (let i = 0; i < 8; i++) all.push((pid >> i) & 1);
  all.push(...bits);
  for (let i = 0; i < 5; i++) all.push((crc >> i) & 1);
  return bitsToBytesLsb(all);
}

/**
 * Decode and validate a token packet.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {{pid: number, pidName: string, packetType: 'token', address?: number,
 *   endpoint?: number, frame?: number, crc: number, valid: true}}
 */
export function decodeUsbTokenPacket(input) {
  const bytes = toBytes(input);
  if (bytes.length !== 3) {
    throw new WireFormatError(`USB token packet is 3 bytes (got ${bytes.length})`, {
      offset: 3,
    });
  }
  const bits = bytesToMpbBits(bytes);
  const pid = readLsbBits(bits, 0, 8);
  if (!usbPidIsValid(pid)) {
    throw new WireFormatError(`USB PID 0x${pid.toString(16)} has an invalid complement nibble`, {
      offset: 0,
      field: 'pid',
    });
  }
  if (!TOKEN_PIDS.has(pid)) {
    throw new WireFormatError(`${usbPidName(pid)} is not a token packet PID`, {
      offset: 0,
      field: 'pid',
    });
  }
  const payloadBits = bits.slice(8, 19);
  const payload = readLsbBits(payloadBits, 0, 11);
  const crc = readLsbBits(bits, 19, 5);
  const expected = usbCrc5Bits(payloadBits);
  if (crc !== expected) {
    throw new WireProtocolError(
      `USB token CRC-5 mismatch: computed 0x${expected.toString(16)} but packet carries 0x${crc.toString(16)}`,
      { expected, actual: crc },
    );
  }
  if (pid === USB_PID.SOF) {
    return { pid, pidName: usbPidName(pid), packetType: 'token', frame: payload, crc, valid: true };
  }
  return {
    pid,
    pidName: usbPidName(pid),
    packetType: 'token',
    address: payload & 0x7f,
    endpoint: (payload >> 7) & 0x0f,
    crc,
    valid: true,
  };
}

/**
 * Encode a data packet: PID byte, payload bytes, then the CRC-16 (little-endian).
 *
 * @param {{pid?: number, data?: Uint8Array|ArrayBuffer|ArrayBufferView|number[]}} packet
 * @returns {Uint8Array}
 */
export function encodeUsbDataPacket(packet) {
  const pid = packet.pid ?? USB_PID.DATA0;
  if (!DATA_PIDS.has(pid)) {
    throw new WireFormatError(`${usbPidName(pid)} is not a data packet PID`, { field: 'pid' });
  }
  const data = toBytes(packet.data);
  const crc = crc16Usb(data);
  return concatBytes([pid], data, [crc & 0xff, (crc >> 8) & 0xff]);
}

/**
 * Decode and validate a data packet.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {{pid: number, pidName: string, packetType: 'data', data: Uint8Array,
 *   crc: number, valid: true}}
 */
export function decodeUsbDataPacket(input) {
  const bytes = toBytes(input);
  if (bytes.length < 3) {
    throw new WireFormatError(`USB data packet is at least 3 bytes (got ${bytes.length})`, {
      offset: bytes.length,
    });
  }
  const pid = bytes[0];
  if (!usbPidIsValid(pid)) {
    throw new WireFormatError(`USB PID 0x${pid.toString(16)} has an invalid complement nibble`, {
      offset: 0,
      field: 'pid',
    });
  }
  if (!DATA_PIDS.has(pid)) {
    throw new WireFormatError(`${usbPidName(pid)} is not a data packet PID`, {
      offset: 0,
      field: 'pid',
    });
  }
  const data = bytes.slice(1, bytes.length - 2);
  const crc = bytes[bytes.length - 2] | (bytes[bytes.length - 1] << 8);
  const expected = crc16Usb(data);
  if (crc !== expected) {
    throw new WireProtocolError(
      `USB data CRC-16 mismatch: computed 0x${expected.toString(16)} but packet carries 0x${crc.toString(16)}`,
      { expected, actual: crc, offset: bytes.length - 2 },
    );
  }
  return { pid, pidName: usbPidName(pid), packetType: 'data', data, crc, valid: true };
}

/**
 * Decode any USB packet: handshake (1 byte), token (3 bytes) or data (>=3).
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 */
export function decodeUsbPacket(input) {
  const bytes = toBytes(input);
  if (bytes.length === 0) throw new WireFormatError('USB packet is empty', { offset: 0 });
  const pid = bytes[0];
  if (!usbPidIsValid(pid)) {
    throw new WireFormatError(`USB PID 0x${pid.toString(16)} has an invalid complement nibble`, {
      offset: 0,
      field: 'pid',
    });
  }
  if (HANDSHAKE_PIDS.has(pid)) {
    if (bytes.length !== 1) {
      throw new WireFormatError(`USB handshake packet is 1 byte (got ${bytes.length})`, {
        offset: 1,
      });
    }
    return { pid, pidName: usbPidName(pid), packetType: 'handshake', valid: true };
  }
  if (TOKEN_PIDS.has(pid)) return decodeUsbTokenPacket(bytes);
  if (DATA_PIDS.has(pid)) return decodeUsbDataPacket(bytes);
  throw new WireUnsupportedError(`unsupported USB PID ${usbPidName(pid)}`, { pid });
}

// ---------------------------------------------------------------------------
// Descriptors
// ---------------------------------------------------------------------------

export const USB_DESCRIPTOR_TYPE = Object.freeze({
  DEVICE: 0x01,
  CONFIGURATION: 0x02,
  STRING: 0x03,
  INTERFACE: 0x04,
  ENDPOINT: 0x05,
  DEVICE_QUALIFIER: 0x06,
  OTHER_SPEED_CONFIGURATION: 0x07,
  INTERFACE_POWER: 0x08,
  OTG: 0x09,
  DEBUG: 0x0a,
  INTERFACE_ASSOCIATION: 0x0b,
  BOS: 0x0f,
  DEVICE_CAPABILITY: 0x10,
  HID: 0x21,
  REPORT: 0x22,
  PHYSICAL: 0x23,
  HUB: 0x29,
  SUPERSPEED_HUB: 0x2a,
  SS_ENDPOINT_COMPANION: 0x30,
});

const DESCRIPTOR_NAMES = new Map(Object.entries(USB_DESCRIPTOR_TYPE).map(([k, v]) => [v, k]));

/** @param {number} type @returns {string} */
export function usbDescriptorTypeName(type) {
  return DESCRIPTOR_NAMES.get(type) ?? `0x${type.toString(16).padStart(2, '0')}`;
}

export const USB_CLASS = Object.freeze({
  AUDIO: 0x01,
  CDC: 0x02,
  HID: 0x03,
  PHYSICAL: 0x05,
  IMAGE: 0x06,
  PRINTER: 0x07,
  MASS_STORAGE: 0x08,
  HUB: 0x09,
  CDC_DATA: 0x0a,
  SMART_CARD: 0x0b,
  VIDEO: 0x0e,
  WIRELESS: 0xe0,
  MISCELLANEOUS: 0xef,
  APPLICATION: 0xfe,
  VENDOR: 0xff,
});

function u16le(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function u32le(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) |
    (bytes[offset + 3] << 24)) >>> 0;
}

function putU16le(out, offset, value) {
  out[offset] = value & 0xff;
  out[offset + 1] = (value >> 8) & 0xff;
}

function putU32le(out, offset, value) {
  out[offset] = value & 0xff;
  out[offset + 1] = (value >> 8) & 0xff;
  out[offset + 2] = (value >> 16) & 0xff;
  out[offset + 3] = (value >> 24) & 0xff;
}

/**
 * Build one descriptor from its type and body bytes.
 *
 * @param {number} type
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} body
 * @returns {Uint8Array}
 */
export function encodeUsbDescriptor(type, body = []) {
  const payload = toBytes(body);
  if (payload.length + 2 > 0xff) {
    throw new RangeError(`USB descriptor body is too long (${payload.length} bytes)`);
  }
  return concatBytes([payload.length + 2, type & 0xff], payload);
}

/** @param {Record<string, any>} fields @returns {Uint8Array} */
export function encodeUsbDeviceDescriptor(fields = {}) {
  const out = new Uint8Array(18);
  out[0] = 18;
  out[1] = USB_DESCRIPTOR_TYPE.DEVICE;
  putU16le(out, 2, fields.bcdUSB ?? 0x0200);
  out[4] = fields.bDeviceClass ?? 0;
  out[5] = fields.bDeviceSubClass ?? 0;
  out[6] = fields.bDeviceProtocol ?? 0;
  out[7] = fields.bMaxPacketSize0 ?? 64;
  putU16le(out, 8, fields.idVendor ?? 0);
  putU16le(out, 10, fields.idProduct ?? 0);
  putU16le(out, 12, fields.bcdDevice ?? 0x0100);
  out[14] = fields.iManufacturer ?? 0;
  out[15] = fields.iProduct ?? 0;
  out[16] = fields.iSerialNumber ?? 0;
  out[17] = fields.bNumConfigurations ?? 1;
  return out;
}

/** @param {Record<string, any>} fields @returns {Uint8Array} */
export function encodeUsbConfigurationDescriptor(fields = {}) {
  const out = new Uint8Array(9);
  out[0] = 9;
  out[1] = USB_DESCRIPTOR_TYPE.CONFIGURATION;
  putU16le(out, 2, fields.wTotalLength ?? 9);
  out[4] = fields.bNumInterfaces ?? 0;
  out[5] = fields.bConfigurationValue ?? 1;
  out[6] = fields.iConfiguration ?? 0;
  out[7] = fields.bmAttributes ?? 0x80;
  out[8] = fields.bMaxPower ?? 50;
  return out;
}

/** @param {Record<string, any>} fields @returns {Uint8Array} */
export function encodeUsbInterfaceDescriptor(fields = {}) {
  const out = new Uint8Array(9);
  out[0] = 9;
  out[1] = USB_DESCRIPTOR_TYPE.INTERFACE;
  out[2] = fields.bInterfaceNumber ?? 0;
  out[3] = fields.bAlternateSetting ?? 0;
  out[4] = fields.bNumEndpoints ?? 0;
  out[5] = fields.bInterfaceClass ?? 0;
  out[6] = fields.bInterfaceSubClass ?? 0;
  out[7] = fields.bInterfaceProtocol ?? 0;
  out[8] = fields.iInterface ?? 0;
  return out;
}

/** @param {Record<string, any>} fields @returns {Uint8Array} */
export function encodeUsbEndpointDescriptor(fields = {}) {
  const out = new Uint8Array(7);
  out[0] = 7;
  out[1] = USB_DESCRIPTOR_TYPE.ENDPOINT;
  out[2] = fields.bEndpointAddress ?? 0;
  out[3] = fields.bmAttributes ?? 0;
  putU16le(out, 4, fields.wMaxPacketSize ?? 64);
  out[6] = fields.bInterval ?? 0;
  return out;
}

/**
 * Encode a string descriptor (index 1 and above): the body is a sequence of
 * UTF-16LE code units. String index zero is the language-ID descriptor and is
 * built with `encodeUsbLangIdDescriptor`.
 *
 * @param {string} text
 * @returns {Uint8Array}
 */
export function encodeUsbStringDescriptor(text) {
  if (typeof text !== 'string') {
    throw new TypeError('USB string descriptor text must be a string');
  }
  const body = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i++) putU16le(body, i * 2, text.charCodeAt(i));
  return encodeUsbDescriptor(USB_DESCRIPTOR_TYPE.STRING, body);
}

/**
 * Encode the string descriptor at index zero: one or more 16-bit language IDs.
 *
 * @param {number|number[]} langIDs
 * @returns {Uint8Array}
 */
export function encodeUsbLangIdDescriptor(langIDs = 0x0409) {
  const list = Array.isArray(langIDs) ? langIDs : [langIDs];
  if (list.length === 0) {
    throw new WireFormatError('USB language-ID descriptor needs at least one ID');
  }
  const body = new Uint8Array(list.length * 2);
  for (let i = 0; i < list.length; i++) {
    if (!Number.isInteger(list[i]) || list[i] < 0 || list[i] > 0xffff) {
      throw new RangeError(`USB language ID must be 16 bits (got ${list[i]})`);
    }
    putU16le(body, i * 2, list[i]);
  }
  return encodeUsbDescriptor(USB_DESCRIPTOR_TYPE.STRING, body);
}

/** @param {Record<string, any>} fields @returns {Uint8Array} */
export function encodeUsbHidDescriptor(fields = {}) {
  const out = new Uint8Array(9);
  out[0] = 9;
  out[1] = USB_DESCRIPTOR_TYPE.HID;
  putU16le(out, 2, fields.bcdHID ?? 0x0111);
  out[4] = fields.bCountryCode ?? 0;
  out[5] = fields.bNumDescriptors ?? 1;
  out[6] = fields.bDescriptorType ?? USB_DESCRIPTOR_TYPE.REPORT;
  putU16le(out, 7, fields.wDescriptorLength ?? 0);
  return out;
}

/** @param {Record<string, any>} fields @returns {Uint8Array} */
export function encodeUsbInterfaceAssociationDescriptor(fields = {}) {
  const out = new Uint8Array(8);
  out[0] = 8;
  out[1] = USB_DESCRIPTOR_TYPE.INTERFACE_ASSOCIATION;
  out[2] = fields.bFirstInterface ?? 0;
  out[3] = fields.bInterfaceCount ?? 1;
  out[4] = fields.bFunctionClass ?? 0;
  out[5] = fields.bFunctionSubClass ?? 0;
  out[6] = fields.bFunctionProtocol ?? 0;
  out[7] = fields.iFunction ?? 0;
  return out;
}

/**
 * Build a configuration descriptor followed by its interfaces and endpoints.
 *
 * `interfaces` entries accept `{ interface, endpoints, descriptors }`; an
 * endpoint entry is a descriptor field object, and `descriptors` may contain
 * raw `Uint8Array`s or `{type, body}` objects for class-specific data.
 *
 * @param {Record<string, any>} config
 * @param {Array<Record<string, any>>} [interfaces]
 * @returns {Uint8Array}
 */
export function encodeUsbConfiguration(config = {}, interfaces = []) {
  const parts = [];
  for (const entry of interfaces) {
    const iface = entry.interface ?? entry;
    const endpoints = entry.endpoints ?? iface.endpoints ?? [];
    const extras = entry.descriptors ?? iface.descriptors ?? [];
    const ifaceBytes = encodeUsbInterfaceDescriptor({
      ...iface,
      bNumEndpoints: iface.bNumEndpoints ?? endpoints.length,
    });
    parts.push(ifaceBytes);
    for (const endpoint of endpoints) parts.push(encodeUsbEndpointDescriptor(endpoint));
    for (const extra of extras) {
      parts.push(extra instanceof Uint8Array ? extra : encodeUsbDescriptor(extra.type, extra.body));
    }
  }
  const body = concatBytes(...parts);
  const totalLength = 9 + body.length;
  const configBytes = encodeUsbConfigurationDescriptor({
    ...config,
    wTotalLength: totalLength,
    bNumInterfaces: config.bNumInterfaces ?? interfaces.length,
  });
  return concatBytes(configBytes, body);
}

/** @param {Uint8Array} bytes */
function parseDeviceDescriptor(bytes) {
  if (bytes.length < 18) throw new WireFormatError('USB device descriptor is truncated', { offset: bytes.length });
  return {
    bLength: bytes[0],
    bDescriptorType: bytes[1],
    bcdUSB: u16le(bytes, 2),
    bDeviceClass: bytes[4],
    bDeviceSubClass: bytes[5],
    bDeviceProtocol: bytes[6],
    bMaxPacketSize0: bytes[7],
    idVendor: u16le(bytes, 8),
    idProduct: u16le(bytes, 10),
    bcdDevice: u16le(bytes, 12),
    iManufacturer: bytes[14],
    iProduct: bytes[15],
    iSerialNumber: bytes[16],
    bNumConfigurations: bytes[17],
  };
}

/** @param {Uint8Array} bytes */
function parseConfigurationDescriptor(bytes) {
  if (bytes.length < 9) throw new WireFormatError('USB configuration descriptor is truncated', { offset: bytes.length });
  return {
    bLength: bytes[0],
    bDescriptorType: bytes[1],
    wTotalLength: u16le(bytes, 2),
    bNumInterfaces: bytes[4],
    bConfigurationValue: bytes[5],
    iConfiguration: bytes[6],
    bmAttributes: bytes[7],
    bMaxPower: bytes[8],
    selfPowered: (bytes[7] & 0x40) !== 0,
    remoteWakeup: (bytes[7] & 0x20) !== 0,
  };
}

/** @param {Uint8Array} bytes */
function parseInterfaceDescriptor(bytes) {
  if (bytes.length < 9) throw new WireFormatError('USB interface descriptor is truncated', { offset: bytes.length });
  return {
    bLength: bytes[0],
    bDescriptorType: bytes[1],
    bInterfaceNumber: bytes[2],
    bAlternateSetting: bytes[3],
    bNumEndpoints: bytes[4],
    bInterfaceClass: bytes[5],
    bInterfaceSubClass: bytes[6],
    bInterfaceProtocol: bytes[7],
    iInterface: bytes[8],
  };
}

/** @param {Uint8Array} bytes */
function parseEndpointDescriptor(bytes) {
  if (bytes.length < 7) throw new WireFormatError('USB endpoint descriptor is truncated', { offset: bytes.length });
  const address = bytes[2];
  const attributes = bytes[3];
  const maxPacket = u16le(bytes, 4);
  return {
    bLength: bytes[0],
    bDescriptorType: bytes[1],
    bEndpointAddress: address,
    bmAttributes: attributes,
    wMaxPacketSize: maxPacket,
    bInterval: bytes[6],
    direction: address & 0x80 ? 'in' : 'out',
    number: address & 0x0f,
    transferType: usbTransferType(attributes),
    synchronization: (attributes >> 2) & 0x03,
    usageType: (attributes >> 4) & 0x03,
    maxPacketSize: maxPacket & 0x07ff,
    additionalTransactions: (maxPacket >> 11) & 0x03,
  };
}

/** @param {Uint8Array} bytes */
function parseHidDescriptor(bytes) {
  if (bytes.length < 9) throw new WireFormatError('USB HID descriptor is truncated', { offset: bytes.length });
  return {
    bLength: bytes[0],
    bDescriptorType: bytes[1],
    bcdHID: u16le(bytes, 2),
    bCountryCode: bytes[4],
    bNumDescriptors: bytes[5],
    bDescriptorType2: bytes[6],
    wDescriptorLength: u16le(bytes, 7),
  };
}

/** @param {Uint8Array} bytes */
function parseStringDescriptor(bytes) {
  if (bytes.length < 2) throw new WireFormatError('USB string descriptor is truncated', { offset: bytes.length });
  if ((bytes.length - 2) % 2 !== 0) {
    throw new WireFormatError('USB string descriptor has an odd UTF-16 payload', {
      offset: bytes.length - 1,
    });
  }
  let text = '';
  const langIDs = [];
  for (let offset = 2; offset + 1 < bytes.length; offset += 2) {
    const unit = u16le(bytes, offset);
    langIDs.push(unit);
    text += String.fromCharCode(unit);
  }
  return {
    bLength: bytes[0],
    bDescriptorType: bytes[1],
    string: text,
    langIDs,
  };
}

/** @param {Uint8Array} bytes */
function parseDeviceQualifierDescriptor(bytes) {
  if (bytes.length < 10) throw new WireFormatError('USB device qualifier descriptor is truncated', { offset: bytes.length });
  return {
    bLength: bytes[0],
    bDescriptorType: bytes[1],
    bcdUSB: u16le(bytes, 2),
    bDeviceClass: bytes[4],
    bDeviceSubClass: bytes[5],
    bDeviceProtocol: bytes[6],
    bMaxPacketSize0: bytes[7],
    bNumConfigurations: bytes[8],
    bReserved: bytes[9],
  };
}

/** @param {Uint8Array} bytes */
function parseBosDescriptor(bytes) {
  if (bytes.length < 5) throw new WireFormatError('USB BOS descriptor is truncated', { offset: bytes.length });
  const capabilities = [];
  let offset = 5;
  while (offset + 3 <= bytes.length) {
    const length = bytes[offset];
    if (length < 3 || offset + length > bytes.length) {
      throw new WireFormatError('USB BOS capability descriptor has an invalid length', {
        offset,
        field: 'bLength',
      });
    }
    capabilities.push({
      bLength: length,
      bDescriptorType: bytes[offset + 1],
      bDevCapabilityType: bytes[offset + 2],
      data: bytes.slice(offset + 3, offset + length),
    });
    offset += length;
  }
  return {
    bLength: bytes[0],
    bDescriptorType: bytes[1],
    wTotalLength: u16le(bytes, 2),
    bNumDeviceCaps: bytes[4],
    capabilities,
  };
}

/** @param {Uint8Array} bytes */
function parseSsEndpointCompanion(bytes) {
  if (bytes.length < 6) throw new WireFormatError('USB SuperSpeed endpoint companion is truncated', { offset: bytes.length });
  return {
    bLength: bytes[0],
    bDescriptorType: bytes[1],
    bMaxBurst: bytes[2],
    bmAttributes: bytes[3],
    wBytesPerInterval: u16le(bytes, 4),
  };
}

/**
 * Parse a descriptor stream into individual descriptors. Unknown descriptor
 * types are preserved as raw bytes so class-specific data is not lost.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {Array<{type: number, typeName: string, length: number, offset: number,
 *   raw: Uint8Array, fields: Record<string, any>}>}
 */
export function parseUsbDescriptors(input) {
  const bytes = toBytes(input);
  const descriptors = [];
  let offset = 0;
  while (offset < bytes.length) {
    if (offset + 2 > bytes.length) {
      throw new WireFormatError('USB descriptor header is truncated', { offset });
    }
    const length = bytes[offset];
    const type = bytes[offset + 1];
    if (length < 2) {
      throw new WireFormatError(`USB descriptor length ${length} is invalid`, {
        offset,
        field: 'bLength',
      });
    }
    if (offset + length > bytes.length) {
      throw new WireFormatError('USB descriptor extends past the input', {
        offset,
        field: 'bLength',
      });
    }
    const raw = bytes.slice(offset, offset + length);
    let fields;
    switch (type) {
      case USB_DESCRIPTOR_TYPE.DEVICE:
        fields = parseDeviceDescriptor(raw);
        break;
      case USB_DESCRIPTOR_TYPE.CONFIGURATION:
      case USB_DESCRIPTOR_TYPE.OTHER_SPEED_CONFIGURATION:
        fields = parseConfigurationDescriptor(raw);
        break;
      case USB_DESCRIPTOR_TYPE.STRING:
        fields = parseStringDescriptor(raw);
        break;
      case USB_DESCRIPTOR_TYPE.INTERFACE:
        fields = parseInterfaceDescriptor(raw);
        break;
      case USB_DESCRIPTOR_TYPE.ENDPOINT:
        fields = parseEndpointDescriptor(raw);
        break;
      case USB_DESCRIPTOR_TYPE.DEVICE_QUALIFIER:
        fields = parseDeviceQualifierDescriptor(raw);
        break;
      case USB_DESCRIPTOR_TYPE.BOS:
        fields = parseBosDescriptor(raw);
        break;
      case USB_DESCRIPTOR_TYPE.HID:
        fields = parseHidDescriptor(raw);
        break;
      case USB_DESCRIPTOR_TYPE.SUPERSPEED_ENDPOINT_COMPANION:
        fields = parseSsEndpointCompanion(raw);
        break;
      default:
        fields = { bLength: length, bDescriptorType: type };
    }
    descriptors.push({
      type,
      typeName: usbDescriptorTypeName(type),
      length,
      offset,
      raw,
      fields,
    });
    offset += length;
  }
  return descriptors;
}

/**
 * Parse a complete configuration descriptor blob into a small tree.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 */
export function parseUsbConfiguration(input) {
  const descriptors = parseUsbDescriptors(input);
  const configuration = descriptors.find((d) => d.type === USB_DESCRIPTOR_TYPE.CONFIGURATION);
  if (!configuration) {
    throw new WireFormatError('USB configuration blob has no configuration descriptor', {
      offset: 0,
    });
  }
  const interfaces = [];
  let current = null;
  for (const descriptor of descriptors) {
    if (descriptor.type === USB_DESCRIPTOR_TYPE.CONFIGURATION ||
        descriptor.type === USB_DESCRIPTOR_TYPE.OTHER_SPEED_CONFIGURATION) {
      continue;
    }
    if (descriptor.type === USB_DESCRIPTOR_TYPE.INTERFACE) {
      current = { interface: descriptor, endpoints: [], descriptors: [] };
      interfaces.push(current);
    } else if (current) {
      if (descriptor.type === USB_DESCRIPTOR_TYPE.ENDPOINT) current.endpoints.push(descriptor);
      else current.descriptors.push(descriptor);
    }
  }
  return { configuration, interfaces, descriptors };
}

/**
 * Human-readable endpoint transfer type from `bmAttributes`.
 * @param {number} attributes
 * @returns {'control'|'isochronous'|'bulk'|'interrupt'}
 */
export function usbTransferType(attributes) {
  switch (attributes & 0x03) {
    case 0:
      return 'control';
    case 1:
      return 'isochronous';
    case 2:
      return 'bulk';
    default:
      return 'interrupt';
  }
}

// ---------------------------------------------------------------------------
// Control transfers
// ---------------------------------------------------------------------------

export const USB_REQUEST = Object.freeze({
  GET_STATUS: 0x00,
  CLEAR_FEATURE: 0x01,
  SET_FEATURE: 0x03,
  SET_ADDRESS: 0x05,
  GET_DESCRIPTOR: 0x06,
  SET_DESCRIPTOR: 0x07,
  GET_CONFIGURATION: 0x08,
  SET_CONFIGURATION: 0x09,
  GET_INTERFACE: 0x0a,
  SET_INTERFACE: 0x0b,
  SYNCH_FRAME: 0x0c,
});

const STANDARD_REQUEST_NAMES = new Map(Object.entries(USB_REQUEST).map(([k, v]) => [v, k]));

export const USB_REQUEST_TYPE = Object.freeze({
  STANDARD: 0,
  CLASS: 1,
  VENDOR: 2,
  DEVICE: 0,
  INTERFACE: 1,
  ENDPOINT: 2,
  OTHER: 3,
  HOST_TO_DEVICE: 0,
  DEVICE_TO_HOST: 0x80,
});

/**
 * Encode an 8-byte control-transfer setup packet.
 *
 * @param {{direction?: 'in'|'out', type?: 'standard'|'class'|'vendor',
 *   recipient?: 'device'|'interface'|'endpoint'|'other', request: number,
 *   value?: number, index?: number, length?: number}} setup
 * @returns {Uint8Array}
 */
export function encodeUsbSetupPacket(setup) {
  const direction = setup.direction ?? 'out';
  const type = setup.type ?? 'standard';
  const recipient = setup.recipient ?? 'device';
  const typeCode = { standard: 0, class: 1, vendor: 2 }[type];
  const recipientCode = { device: 0, interface: 1, endpoint: 2, other: 3 }[recipient];
  if (typeCode === undefined) {
    throw new WireFormatError(`unknown USB request type ${type}`, { field: 'type' });
  }
  if (recipientCode === undefined) {
    throw new WireFormatError(`unknown USB request recipient ${recipient}`, { field: 'recipient' });
  }
  const bmRequestType = (direction === 'in' ? 0x80 : 0) | (typeCode << 5) | recipientCode;
  const out = new Uint8Array(8);
  out[0] = bmRequestType;
  out[1] = setup.request & 0xff;
  putU16le(out, 2, setup.value ?? 0);
  putU16le(out, 4, setup.index ?? 0);
  putU16le(out, 6, setup.length ?? 0);
  return out;
}

/**
 * Decode and validate an 8-byte setup packet.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 */
export function decodeUsbSetupPacket(input) {
  const bytes = toBytes(input);
  if (bytes.length !== 8) {
    throw new WireFormatError(`USB setup packet is 8 bytes (got ${bytes.length})`, {
      offset: Math.min(bytes.length, 8),
    });
  }
  const bmRequestType = bytes[0];
  const request = bytes[1];
  const direction = bmRequestType & 0x80 ? 'in' : 'out';
  const typeCode = (bmRequestType >> 5) & 0x03;
  const recipientCode = bmRequestType & 0x1f;
  const type = ['standard', 'class', 'vendor', 'reserved'][typeCode];
  const recipient = ['device', 'interface', 'endpoint', 'other'][recipientCode] ??
    `recipient-${recipientCode}`;
  return {
    bmRequestType,
    direction,
    type,
    recipient,
    request,
    requestName: type === 'standard' ? STANDARD_REQUEST_NAMES.get(request) : undefined,
    value: u16le(bytes, 2),
    index: u16le(bytes, 4),
    length: u16le(bytes, 6),
  };
}

// ---------------------------------------------------------------------------
// HID report descriptors and reports (implemented in ./hid.js)
// ---------------------------------------------------------------------------

// Kept as a re-export so existing USB callers and the wire barrel keep seeing
// the same HID names after the module split.
export * from './hid.js';

// ---------------------------------------------------------------------------
// Bulk-Only Transport (BOT) and SCSI
// ---------------------------------------------------------------------------

export const USB_BOT_SIGNATURE_CBW = 0x43425355;
export const USB_BOT_SIGNATURE_CSW = 0x53425355;
export const USB_BOT_STATUS = Object.freeze({ PASSED: 0, FAILED: 1, PHASE_ERROR: 2 });
export const USB_BOT_DIRECTION = Object.freeze({ OUT: 0x00, IN: 0x80 });

/**
 * Encode a 31-byte Command Block Wrapper.
 *
 * @param {{tag: number, dataTransferLength?: number, direction?: 'in'|'out',
 *   flags?: number, lun?: number, cdb: Uint8Array|ArrayBuffer|ArrayBufferView|number[]}} cbw
 * @returns {Uint8Array}
 */
export function encodeBotCbw(cbw) {
  const cdb = toBytes(cbw.cdb);
  if (cdb.length === 0 || cdb.length > 16) {
    throw new WireFormatError(`SCSI CDB must be 1..16 bytes (got ${cdb.length})`, {
      field: 'cdb',
    });
  }
  const tag = cbw.tag ?? 0;
  if (!Number.isInteger(tag) || tag < 0 || tag > 0xffffffff) {
    throw new RangeError(`BOT tag must be a 32-bit unsigned integer (got ${tag})`);
  }
  const out = new Uint8Array(31);
  putU32le(out, 0, USB_BOT_SIGNATURE_CBW);
  putU32le(out, 4, tag);
  putU32le(out, 8, cbw.dataTransferLength ?? 0);
  out[12] = cbw.flags ?? (cbw.direction === 'in' ? USB_BOT_DIRECTION.IN : USB_BOT_DIRECTION.OUT);
  out[13] = (cbw.lun ?? 0) & 0x0f;
  out[14] = cdb.length & 0x1f;
  out.set(cdb, 15);
  return out;
}

/**
 * Decode and validate a Command Block Wrapper.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 */
export function decodeBotCbw(input) {
  const bytes = toBytes(input);
  if (bytes.length < 31) {
    throw new WireFormatError(`BOT CBW is 31 bytes (got ${bytes.length})`, { offset: bytes.length });
  }
  const signature = u32le(bytes, 0);
  if (signature !== USB_BOT_SIGNATURE_CBW) {
    throw new WireFormatError(
      `BOT CBW signature is 0x${signature.toString(16)} (expected 0x${USB_BOT_SIGNATURE_CBW.toString(16)})`,
      { offset: 0, field: 'signature' },
    );
  }
  const cdbLength = bytes[14] & 0x1f;
  if (cdbLength === 0 || cdbLength > 16) {
    throw new WireFormatError(`BOT CBW CDB length ${cdbLength} is invalid`, {
      offset: 14,
      field: 'cdbLength',
    });
  }
  return {
    signature,
    tag: u32le(bytes, 4),
    dataTransferLength: u32le(bytes, 8),
    flags: bytes[12],
    direction: bytes[12] & 0x80 ? 'in' : 'out',
    lun: bytes[13] & 0x0f,
    cdbLength,
    cdb: bytes.slice(15, 15 + cdbLength),
  };
}

/**
 * Encode a 13-byte Command Status Wrapper.
 * @param {{tag: number, residue?: number, status?: number}} csw
 * @returns {Uint8Array}
 */
export function encodeBotCsw(csw) {
  const out = new Uint8Array(13);
  putU32le(out, 0, USB_BOT_SIGNATURE_CSW);
  putU32le(out, 4, csw.tag ?? 0);
  putU32le(out, 8, csw.residue ?? 0);
  out[12] = csw.status ?? USB_BOT_STATUS.PASSED;
  return out;
}

/** @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input */
export function decodeBotCsw(input) {
  const bytes = toBytes(input);
  if (bytes.length < 13) {
    throw new WireFormatError(`BOT CSW is 13 bytes (got ${bytes.length})`, { offset: bytes.length });
  }
  const signature = u32le(bytes, 0);
  if (signature !== USB_BOT_SIGNATURE_CSW) {
    throw new WireFormatError(
      `BOT CSW signature is 0x${signature.toString(16)} (expected 0x${USB_BOT_SIGNATURE_CSW.toString(16)})`,
      { offset: 0, field: 'signature' },
    );
  }
  const status = bytes[12];
  if (status > 2) {
    throw new WireFormatError(`BOT CSW status ${status} is reserved`, { offset: 12, field: 'status' });
  }
  return {
    signature,
    tag: u32le(bytes, 4),
    residue: u32le(bytes, 8),
    status,
    statusName: ['passed', 'failed', 'phase-error'][status],
  };
}

function be16(bytes, offset) {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function be32(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) |
    (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function putBe16(out, offset, value) {
  out[offset] = (value >> 8) & 0xff;
  out[offset + 1] = value & 0xff;
}

function putBe32(out, offset, value) {
  out[offset] = (value >> 24) & 0xff;
  out[offset + 1] = (value >> 16) & 0xff;
  out[offset + 2] = (value >> 8) & 0xff;
  out[offset + 3] = value & 0xff;
}

/** Build a standard 18-byte SCSI sense buffer. */
export function scsiSenseData({ key = 0, asc = 0, ascq = 0 } = {}) {
  return Uint8Array.from([0x70, 0, key & 0x0f, 0, 0, 0, 0, 10, 0, 0, 0, 0, asc, ascq, 0, 0, 0, 0]);
}

export const SCSI_SENSE = Object.freeze({
  NO_SENSE: 0x00,
  RECOVERED_ERROR: 0x01,
  NOT_READY: 0x02,
  MEDIUM_ERROR: 0x03,
  HARDWARE_ERROR: 0x04,
  ILLEGAL_REQUEST: 0x05,
  UNIT_ATTENTION: 0x06,
  DATA_PROTECT: 0x07,
  BLANK_CHECK: 0x08,
  VENDOR_SPECIFIC: 0x09,
  COPY_ABORTED: 0x0a,
  ABORTED_COMMAND: 0x0b,
  VOLUME_OVERFLOW: 0x0d,
  MISCOMPARE: 0x0e,
});

/** @param {number} lba @param {number} count @param {Record<string, any>} [opts] */
export function scsiRead10Cdb(lba, count, opts = {}) {
  const out = new Uint8Array(10);
  out[0] = 0x28;
  out[1] = opts.flags ?? 0;
  putBe32(out, 2, lba);
  out[6] = opts.group ?? 0;
  putBe16(out, 7, count);
  out[9] = opts.control ?? 0;
  return out;
}

/** @param {number} lba @param {number} count @param {Record<string, any>} [opts] */
export function scsiWrite10Cdb(lba, count, opts = {}) {
  const out = new Uint8Array(10);
  out[0] = 0x2a;
  out[1] = opts.flags ?? 0;
  putBe32(out, 2, lba);
  out[6] = opts.group ?? 0;
  putBe16(out, 7, count);
  out[9] = opts.control ?? 0;
  return out;
}

export function scsiInquiryCdb({ evpd = false, pageCode = 0, allocationLength = 36 } = {}) {
  const out = new Uint8Array(6);
  out[0] = 0x12;
  out[1] = evpd ? 1 : 0;
  out[2] = pageCode & 0xff;
  putBe16(out, 3, allocationLength);
  return out;
}

export function scsiReadCapacity10Cdb(opts = {}) {
  const out = new Uint8Array(10);
  out[0] = 0x25;
  out[1] = opts.pmi ? 1 : 0;
  putBe32(out, 2, opts.lba ?? 0);
  out[9] = opts.control ?? 0;
  return out;
}

export function scsiRequestSenseCdb(allocationLength = 18) {
  return Uint8Array.from([0x03, 0, 0, 0, allocationLength & 0xff, 0]);
}

/**
 * A small SCSI direct-access block device. Blocks are stored sparsely in a
 * `Map`; absent blocks read as zeroes. Unsupported opcodes return a CHECK
 * CONDITION with ILLEGAL REQUEST sense data rather than silently succeeding.
 */
export class ScsiDisk {
  constructor(opts = {}) {
    this.blockSize = opts.blockSize ?? 512;
    this.blockCount = opts.blockCount ?? 1024;
    this.vendor = opts.vendor ?? 'MSR';
    this.product = opts.product ?? 'JS BLOCK DEVICE';
    this.revision = opts.revision ?? '1.0';
    this.blocks = new Map();
    this.sense = scsiSenseData({});
    this.preventRemoval = false;
  }

  /** @param {number} lba */
  readBlock(lba) {
    if (!Number.isInteger(lba) || lba < 0 || lba >= this.blockCount) {
      throw new WireFormatError(`SCSI read block ${lba} is outside 0..${this.blockCount - 1}`, {
        field: 'lba',
      });
    }
    return this.blocks.get(lba)?.slice() ?? new Uint8Array(this.blockSize);
  }

  /** @param {number} lba @param {Uint8Array|number[]} data */
  writeBlock(lba, data) {
    if (!Number.isInteger(lba) || lba < 0 || lba >= this.blockCount) {
      throw new WireFormatError(`SCSI write block ${lba} is outside 0..${this.blockCount - 1}`, {
        field: 'lba',
      });
    }
    const bytes = toBytes(data);
    const block = new Uint8Array(this.blockSize);
    block.set(bytes.slice(0, this.blockSize));
    this.blocks.set(lba, block);
  }

  /** @param {number} lba @param {number} count */
  read(lba, count) {
    if (lba + count > this.blockCount) {
      throw new WireFormatError(
        `SCSI read of ${count} blocks at ${lba} runs past the end of the disk`,
        { field: 'count' },
      );
    }
    const out = new Uint8Array(count * this.blockSize);
    for (let i = 0; i < count; i++) out.set(this.readBlock(lba + i), i * this.blockSize);
    return out;
  }

  /** @param {number} lba @param {Uint8Array|number[]} data */
  write(lba, data) {
    const bytes = toBytes(data);
    if (bytes.length % this.blockSize !== 0) {
      throw new WireFormatError(
        `SCSI write length ${bytes.length} is not a multiple of the block size ${this.blockSize}`,
        { field: 'length' },
      );
    }
    const count = bytes.length / this.blockSize;
    if (lba + count > this.blockCount) {
      throw new WireFormatError(
        `SCSI write of ${count} blocks at ${lba} runs past the end of the disk`,
        { field: 'count' },
      );
    }
    for (let i = 0; i < count; i++) {
      this.writeBlock(lba + i, bytes.slice(i * this.blockSize, (i + 1) * this.blockSize));
    }
  }

  _inquiry() {
    const out = new Uint8Array(36);
    out[0] = 0x00; // direct-access block device, connected
    out[1] = 0x00;
    out[2] = 0x05; // SPC-3
    out[3] = 0x02; // response data format
    out[4] = 31;
    out[7] = 0x02;
    const vendor = this.vendor.padEnd(8, ' ').slice(0, 8);
    const product = this.product.padEnd(16, ' ').slice(0, 16);
    const revision = this.revision.padEnd(4, ' ').slice(0, 4);
    for (let i = 0; i < 8; i++) out[8 + i] = vendor.charCodeAt(i);
    for (let i = 0; i < 16; i++) out[16 + i] = product.charCodeAt(i);
    for (let i = 0; i < 4; i++) out[32 + i] = revision.charCodeAt(i);
    return out;
  }

  _capacity() {
    const out = new Uint8Array(8);
    putBe32(out, 0, Math.max(0, this.blockCount - 1));
    putBe32(out, 4, this.blockSize);
    return out;
  }

  /**
   * Execute one SCSI CDB.
   *
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
   * @param {{data?: Uint8Array|ArrayBuffer|ArrayBufferView|number[]}} [opts]
   * @returns {{status: number, statusName: string, data: Uint8Array,
   *   sense: Uint8Array|null, residual: number}}
   */
  execute(input, opts = {}) {
    const cdb = toBytes(input);
    if (cdb.length === 0) throw new WireFormatError('SCSI CDB is empty', { field: 'cdb' });
    const opcode = cdb[0];
    const good = (data = new Uint8Array()) => ({
      status: 0,
      statusName: 'good',
      data: toBytes(data),
      sense: null,
      residual: 0,
    });
    const check = (key, asc, ascq = 0) => {
      this.sense = scsiSenseData({ key, asc, ascq });
      return {
        status: 1,
        statusName: 'check-condition',
        data: new Uint8Array(),
        sense: this.sense.slice(),
        residual: 0,
      };
    };

    switch (opcode) {
      case 0x00: // TEST UNIT READY
        return good();
      case 0x03: { // REQUEST SENSE
        const allocation = cdb[4] ?? 18;
        const data = this.sense.slice(0, Math.max(0, allocation));
        return good(data);
      }
      case 0x12: { // INQUIRY
        const evpd = (cdb[1] & 1) !== 0;
        const page = cdb[2] ?? 0;
        const allocation = be16(cdb, 3);
        let data;
        if (evpd) {
          if (page === 0x00) data = Uint8Array.from([0x00, 0x00, 0x00, 0x02, 0x00, 0x80]);
          else if (page === 0x80) {
            data = new Uint8Array(4 + this.product.length);
            data[0] = 0x00;
            data[1] = 0x80;
            putBe16(data, 2, this.product.length);
            for (let i = 0; i < this.product.length; i++) data[4 + i] = this.product.charCodeAt(i);
          } else {
            return check(SCSI_SENSE.ILLEGAL_REQUEST, 0x24);
          }
        } else {
          data = this._inquiry();
        }
        if (allocation > 0) data = data.slice(0, allocation);
        return good(data);
      }
      case 0x1a: { // MODE SENSE(6)
        const allocation = cdb[4] ?? 4;
        const data = Uint8Array.from([0x03, 0x00, 0x00, 0x00]);
        return good(allocation > 0 ? data.slice(0, allocation) : data);
      }
      case 0x1e: // PREVENT/ALLOW MEDIUM REMOVAL
        this.preventRemoval = (cdb[4] & 1) !== 0;
        return good();
      case 0x25: { // READ CAPACITY(10)
        const data = this._capacity();
        return good(data);
      }
      case 0x28: { // READ(10)
        const lba = be32(cdb, 2);
        const count = be16(cdb, 7);
        if (lba + count > this.blockCount) return check(SCSI_SENSE.ILLEGAL_REQUEST, 0x21);
        return good(this.read(lba, count));
      }
      case 0x2a: { // WRITE(10)
        const lba = be32(cdb, 2);
        const count = be16(cdb, 7);
        const payload = toBytes(opts.data);
        if (payload.length < count * this.blockSize) {
          return check(SCSI_SENSE.ILLEGAL_REQUEST, 0x24);
        }
        if (lba + count > this.blockCount) return check(SCSI_SENSE.ILLEGAL_REQUEST, 0x21);
        this.write(lba, payload.slice(0, count * this.blockSize));
        return good();
      }
      case 0x35: // SYNCHRONIZE CACHE(10)
        return good();
      case 0x5a: { // MODE SENSE(10)
        const allocation = be16(cdb, 7);
        const data = Uint8Array.from([0x00, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
        return good(allocation > 0 ? data.slice(0, allocation) : data);
      }
      default:
        return check(SCSI_SENSE.ILLEGAL_REQUEST, 0x20);
    }
  }
}

/**
 * USB Mass Storage Bulk-Only Transport device combining CBW/CSW framing with a
 * `ScsiDisk`. The caller supplies the data-out payload for WRITE commands.
 */
export class UsbBotDevice {
  constructor(opts = {}) {
    this.disk = opts.disk ?? new ScsiDisk(opts);
  }

  /**
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} cbwBytes
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} [dataOut]
   */
  handleCbw(cbwBytes, dataOut) {
    const cbw = decodeBotCbw(cbwBytes);
    const result = this.disk.execute(cbw.cdb, { data: dataOut });
    let data = result.data ?? new Uint8Array();
    if (cbw.direction === 'out') data = new Uint8Array();
    let status = result.status;
    if (cbw.direction === 'in' && data.length > cbw.dataTransferLength) {
      data = data.slice(0, cbw.dataTransferLength);
      status = USB_BOT_STATUS.PHASE_ERROR;
    }
    const residue = Math.max(0, cbw.dataTransferLength - data.length);
    return {
      cbw,
      data,
      csw: encodeBotCsw({ tag: cbw.tag, residue, status }),
      result,
    };
  }
}

// ---------------------------------------------------------------------------
// CDC ACM
// ---------------------------------------------------------------------------

export const CDC_REQUEST = Object.freeze({
  SET_LINE_CODING: 0x20,
  GET_LINE_CODING: 0x21,
  SET_CONTROL_LINE_STATE: 0x22,
  SEND_BREAK: 0x23,
});

export const CDC_LINE_PARITY = Object.freeze({
  NONE: 0,
  ODD: 1,
  EVEN: 2,
  MARK: 3,
  SPACE: 4,
});

export const CDC_LINE_STOP_BITS = Object.freeze({
  ONE: 0,
  ONE_POINT_FIVE: 1,
  TWO: 2,
});

/**
 * Encode a CDC ACM line coding structure (7 bytes).
 *
 * @param {{baudRate?: number, stopBits?: number, parity?: number, dataBits?: number}} coding
 * @returns {Uint8Array}
 */
export function encodeCdcLineCoding(coding = {}) {
  const out = new Uint8Array(7);
  putU32le(out, 0, coding.baudRate ?? 115200);
  out[4] = coding.stopBits ?? CDC_LINE_STOP_BITS.ONE;
  out[5] = coding.parity ?? CDC_LINE_PARITY.NONE;
  out[6] = coding.dataBits ?? 8;
  return out;
}

/** @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input */
export function decodeCdcLineCoding(input) {
  const bytes = toBytes(input);
  if (bytes.length < 7) {
    throw new WireFormatError(`CDC line coding is 7 bytes (got ${bytes.length})`, {
      offset: bytes.length,
    });
  }
  return {
    baudRate: u32le(bytes, 0),
    stopBits: bytes[4],
    parity: bytes[5],
    dataBits: bytes[6],
  };
}

/**
 * Encode a CDC ACM serial-state notification (10-byte transfer).
 *
 * @param {{interface?: number, dcd?: boolean, dsr?: boolean, break?: boolean,
 *   ring?: boolean, framingError?: boolean, parityError?: boolean,
 *   overrunError?: boolean}} state
 * @returns {Uint8Array}
 */
export function encodeCdcSerialState(state = {}) {
  let bits = 0;
  if (state.dcd) bits |= 1 << 0;
  if (state.dsr) bits |= 1 << 1;
  if (state.break) bits |= 1 << 2;
  if (state.ring) bits |= 1 << 3;
  if (state.framingError) bits |= 1 << 4;
  if (state.parityError) bits |= 1 << 5;
  if (state.overrunError) bits |= 1 << 6;
  const out = new Uint8Array(10);
  out[0] = 0xa1;
  out[1] = 0x20;
  putU16le(out, 2, 0);
  putU16le(out, 4, state.interface ?? 0);
  putU16le(out, 6, 2);
  putU16le(out, 8, bits);
  return out;
}

/**
 * Minimal CDC ACM device: line coding, control-line state, a receive buffer and
 * serial-state notifications. Data bytes are carried verbatim; USB packet
 * framing is supplied by the caller.
 */
export class CdcAcm {
  constructor(opts = {}) {
    this.interface = opts.interface ?? 0;
    this.lineCoding = encodeCdcLineCoding(opts.lineCoding ?? {});
    this.controlLineState = 0;
    this.break = false;
    this.rx = [];
    this.notifications = [];
  }

  /**
   * Handle a class-specific control request.
   *
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} setupBytes
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} [data]
   * @returns {{data: Uint8Array, status: 'success'|'stall'}}
   */
  handleSetup(setupBytes, data) {
    const setup = decodeUsbSetupPacket(setupBytes);
    if (setup.type !== 'class') return { data: new Uint8Array(), status: 'stall' };
    switch (setup.request) {
      case CDC_REQUEST.SET_LINE_CODING:
        this.lineCoding = encodeCdcLineCoding(decodeCdcLineCoding(toBytes(data)));
        return { data: new Uint8Array(), status: 'success' };
      case CDC_REQUEST.GET_LINE_CODING:
        return { data: this.lineCoding.slice(), status: 'success' };
      case CDC_REQUEST.SET_CONTROL_LINE_STATE:
        this.controlLineState = setup.value & 0x03;
        return { data: new Uint8Array(), status: 'success' };
      case CDC_REQUEST.SEND_BREAK:
        this.break = setup.value !== 0;
        return { data: new Uint8Array(), status: 'success' };
      default:
        return { data: new Uint8Array(), status: 'stall' };
    }
  }

  /** @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} data */
  receive(data) {
    for (const byte of toBytes(data)) this.rx.push(byte);
    return this.rx.length;
  }

  /** @param {number} [count] @returns {Uint8Array} */
  read(count = this.rx.length) {
    const taken = this.rx.splice(0, Math.max(0, count));
    return Uint8Array.from(taken);
  }

  /**
   * Queue a serial-state notification and return it.
   * @param {Record<string, any>} state
   */
  notify(state) {
    const notification = encodeCdcSerialState({ interface: this.interface, ...state });
    this.notifications.push(notification);
    return notification;
  }

  get dtr() {
    return (this.controlLineState & 1) !== 0;
  }

  get rts() {
    return (this.controlLineState & 2) !== 0;
  }
}

// ---------------------------------------------------------------------------
// USB Power Delivery
// ---------------------------------------------------------------------------

export const PD_CONTROL_MESSAGE = Object.freeze({
  0x01: 'GoodCRC',
  0x02: 'GotoMin',
  0x03: 'Accept',
  0x04: 'Reject',
  0x05: 'Ping',
  0x06: 'PS_RDY',
  0x07: 'Get_Source_Cap',
  0x08: 'Get_Sink_Cap',
  0x09: 'DR_Swap',
  0x0a: 'PR_Swap',
  0x0b: 'VCONN_Swap',
  0x0c: 'Wait',
  0x0d: 'Soft_Reset',
  0x0e: 'Data_Reset',
  0x0f: 'Not_Supported',
  0x10: 'Get_Source_Cap_Extended',
  0x11: 'Get_Status',
  0x12: 'FR_Swap',
  0x13: 'Get_PPS_Status',
  0x14: 'Get_Country_Codes',
  0x15: 'Get_Sink_Cap_Extended',
  0x16: 'Get_Source_Info',
  0x17: 'Get_Revision',
});

export const PD_DATA_MESSAGE = Object.freeze({
  0x01: 'Source_Capabilities',
  0x02: 'Request',
  0x03: 'BIST',
  0x04: 'Sink_Capabilities',
  0x05: 'Battery_Status',
  0x06: 'Alert',
  0x07: 'Get_Country_Info',
  0x08: 'Enter_USB',
  0x09: 'EPR_Request',
  0x0a: 'EPR_Mode',
  0x0b: 'Source_Info',
  0x0c: 'Revision',
  0x0d: 'Vendor_Defined',
});

export const PD_EXTENDED_MESSAGE = Object.freeze({
  0x01: 'Source_Capabilities_Extended',
  0x02: 'Status',
  0x03: 'Get_Battery_Cap',
  0x04: 'Get_Battery_Status',
  0x05: 'Battery_Capabilities',
  0x06: 'Get_Manufacturer_Info',
  0x07: 'Manufacturer_Info',
  0x08: 'Security_Request',
  0x09: 'Security_Response',
  0x0a: 'Firmware_Update_Request',
  0x0b: 'Firmware_Update_Response',
  0x0c: 'PPS_Status',
  0x0d: 'Country_Info',
  0x0e: 'Country_Codes',
  0x0f: 'Sink_Capabilities_Extended',
});

/**
 * Encode a 16-bit PD message header.
 *
 * @param {{messageType?: number, dataRole?: 'dfp'|'ufp'|boolean,
 *   powerRole?: 'source'|'sink'|boolean, revision?: number, messageId?: number,
 *   dataObjects?: number, count?: number, extended?: boolean}} fields
 * @returns {number}
 */
export function encodePdHeader(fields = {}) {
  let header = 0;
  header |= (fields.messageType ?? 0) & 0x1f;
  const dataRole = fields.dataRole === true || fields.dataRole === 'dfp' ? 1 : 0;
  header |= dataRole << 5;
  let revision = fields.revision ?? 2;
  if (fields.revisionCode !== undefined) revision = fields.revisionCode + 1;
  if (!Number.isInteger(revision) || revision < 1 || revision > 3) {
    throw new RangeError(`PD specification revision must be 1..3 (got ${revision})`);
  }
  header |= (revision - 1) << 6;
  const powerRole = fields.powerRole === true || fields.powerRole === 'source' ? 1 : 0;
  header |= powerRole << 8;
  header |= ((fields.messageId ?? 0) & 0x07) << 9;
  const count = fields.dataObjects ?? fields.count ?? 0;
  if (!Number.isInteger(count) || count < 0 || count > 7) {
    throw new RangeError(`PD data-object count must be 0..7 (got ${count})`);
  }
  header |= count << 12;
  if (fields.extended) header |= 1 << 15;
  return header & 0xffff;
}

/** @param {number} header */
export function decodePdHeader(header) {
  if (!Number.isInteger(header) || header < 0 || header > 0xffff) {
    throw new RangeError(`PD header must be a 16-bit integer (got ${header})`);
  }
  const messageType = header & 0x1f;
  const dataObjects = (header >> 12) & 0x07;
  const extended = (header & 0x8000) !== 0;
  const revisionCode = (header >> 6) & 0x03;
  const revision = revisionCode + 1;
  let messageName;
  if (extended) messageName = PD_EXTENDED_MESSAGE[messageType];
  else if (dataObjects > 0) messageName = PD_DATA_MESSAGE[messageType];
  else messageName = PD_CONTROL_MESSAGE[messageType];
  return {
    header,
    messageType,
    messageName,
    dataRole: header & 0x20 ? 'dfp' : 'ufp',
    revision,
    revisionCode,
    powerRole: header & 0x100 ? 'source' : 'sink',
    messageId: (header >> 9) & 0x07,
    dataObjects,
    extended,
  };
}

/** Build a GoodCRC header that mirrors the received header's ID/roles. */
export function pdGoodCrcHeader(receivedHeader) {
  return (receivedHeader & 0x0fe0) | 0x01;
}

/**
 * Encode a PD message: little-endian header, data objects then the CRC-32.
 * The CRC is the zlib/Ethernet CRC-32 over the header and data bytes, matching
 * the PD specification's CRC-32 of the transmitted (little-endian) words.
 *
 * @param {{header: number|Record<string, any>, data?: number[],
 *   validate?: boolean}} message
 * @returns {Uint8Array}
 */
export function encodePdMessage(message) {
  const header = typeof message.header === 'number'
    ? message.header
    : encodePdHeader(message.header ?? {});
  const dataObjects = message.data ?? message.dataObjects ?? [];
  const count = (header >> 12) & 0x07;
  if (dataObjects.length !== count) {
    throw new WireFormatError(
      `PD header declares ${count} data objects but ${dataObjects.length} were supplied`,
      { field: 'data' },
    );
  }
  const body = new Uint8Array(2 + dataObjects.length * 4);
  putU16le(body, 0, header);
  for (let i = 0; i < dataObjects.length; i++) {
    const value = dataObjects[i];
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
      throw new RangeError(`PD data object ${i} is not a 32-bit unsigned integer`);
    }
    putU32le(body, 2 + i * 4, value >>> 0);
  }
  const crc = crc32IsoHdlc(body);
  const out = new Uint8Array(body.length + 4);
  out.set(body);
  putU32le(out, body.length, crc);
  return out;
}

/**
 * Decode a PD message and validate its CRC.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @param {{validateCrc?: boolean}} [opts]
 */
export function decodePdMessage(input, opts = {}) {
  const bytes = toBytes(input);
  if (bytes.length < 6) {
    throw new WireFormatError(`PD message is at least 6 bytes (got ${bytes.length})`, {
      offset: bytes.length,
    });
  }
  const header = u16le(bytes, 0);
  const count = (header >> 12) & 0x07;
  const expectedLength = 2 + count * 4 + 4;
  if (bytes.length < expectedLength) {
    throw new WireFormatError(
      `PD message needs ${expectedLength} bytes for ${count} data objects (got ${bytes.length})`,
      { offset: bytes.length, field: 'header' },
    );
  }
  if (bytes.length > expectedLength) {
    throw new WireFormatError(
      `PD message has ${bytes.length - expectedLength} trailing bytes`,
      { offset: expectedLength },
    );
  }
  const crc = u32le(bytes, expectedLength - 4);
  const computed = crc32IsoHdlc(bytes.slice(0, expectedLength - 4));
  if (opts.validateCrc !== false && crc !== computed) {
    throw new WireProtocolError(
      `PD CRC-32 mismatch: computed 0x${computed.toString(16)} but message carries 0x${crc.toString(16)}`,
      { expected: computed, actual: crc, offset: expectedLength - 4 },
    );
  }
  const dataObjects = [];
  const data = new Uint8Array(count * 4);
  for (let i = 0; i < count; i++) {
    const object = u32le(bytes, 2 + i * 4);
    dataObjects.push(object);
    putU32le(data, i * 4, object);
  }
  return {
    header,
    headerFields: decodePdHeader(header),
    dataObjects,
    data,
    crc,
    computedCrc: computed,
    valid: crc === computed,
  };
}

const PD_FIXED = 0;
const PD_BATTERY = 1;
const PD_VARIABLE = 2;
const PD_AUGMENTED = 3;

function pdUnits(value, unit, field) {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`PD ${field} must be a non-negative integer (got ${value})`);
  }
  if (value % unit !== 0) {
    throw new RangeError(`PD ${field} ${value} is not a multiple of ${unit}`);
  }
  return value / unit;
}

/**
 * Encode a Power Data Object. Voltages are in mV, currents in mA and power in
 * mW; the wire fields use the specification's 50 mV / 10 mA / 100 mV / 50 mA /
 * 250 mW units.
 *
 * Supported kinds: `fixed`, `battery`, `variable`, `pps`.
 *
 * @param {Record<string, any>} pdo
 * @returns {number}
 */
export function encodePdPdo(pdo) {
  const kind = pdo.kind ?? 'fixed';
  let value = 0;
  switch (kind) {
    case 'fixed': {
      value = PD_FIXED << 30;
      if (pdo.dualRolePower) value |= 1 << 29;
      if (pdo.usbSuspend) value |= 1 << 28;
      if (pdo.unconstrainedPower) value |= 1 << 27;
      if (pdo.usbCommCapable) value |= 1 << 26;
      if (pdo.dualRoleData) value |= 1 << 25;
      value |= ((pdo.peakCurrent ?? 0) & 0x03) << 22;
      if (pdo.eprCapable) value |= 1 << 21;
      value |= (pdUnits(pdo.voltage, 50, 'voltage') & 0x3ff) << 10;
      value |= pdUnits(pdo.maxCurrent, 10, 'maxCurrent') & 0x3ff;
      break;
    }
    case 'battery': {
      value = PD_BATTERY << 30;
      value |= (pdUnits(pdo.maxVoltage, 50, 'maxVoltage') & 0x3ff) << 20;
      value |= (pdUnits(pdo.minVoltage, 50, 'minVoltage') & 0x3ff) << 10;
      value |= pdUnits(pdo.maxPower, 250, 'maxPower') & 0x3ff;
      break;
    }
    case 'variable': {
      value = PD_VARIABLE << 30;
      value |= (pdUnits(pdo.maxVoltage, 50, 'maxVoltage') & 0x3ff) << 20;
      value |= (pdUnits(pdo.minVoltage, 50, 'minVoltage') & 0x3ff) << 10;
      value |= pdUnits(pdo.maxCurrent, 10, 'maxCurrent') & 0x3ff;
      break;
    }
    case 'pps': {
      value = PD_AUGMENTED << 30;
      if (pdo.powerLimited) value |= 1 << 27;
      value |= (pdUnits(pdo.maxVoltage, 100, 'maxVoltage') & 0xff) << 17;
      value |= (pdUnits(pdo.minVoltage, 100, 'minVoltage') & 0xff) << 8;
      value |= pdUnits(pdo.maxCurrent, 50, 'maxCurrent') & 0xff;
      break;
    }
    default:
      throw new WireUnsupportedError(`unsupported PD PDO kind ${kind}`, { kind });
  }
  return value >>> 0;
}

/**
 * Decode a Power Data Object.
 * @param {number} value
 * @returns {Record<string, any>}
 */
export function decodePdPdo(value) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`PD PDO must be a 32-bit unsigned integer (got ${value})`);
  }
  const type = (value >>> 30) & 0x03;
  if (type === PD_FIXED) {
    return {
      kind: 'fixed',
      raw: value >>> 0,
      dualRolePower: (value & (1 << 29)) !== 0,
      usbSuspend: (value & (1 << 28)) !== 0,
      unconstrainedPower: (value & (1 << 27)) !== 0,
      usbCommCapable: (value & (1 << 26)) !== 0,
      dualRoleData: (value & (1 << 25)) !== 0,
      peakCurrent: (value >>> 22) & 0x03,
      eprCapable: (value & (1 << 21)) !== 0,
      voltage: ((value >>> 10) & 0x3ff) * 50,
      maxCurrent: (value & 0x3ff) * 10,
    };
  }
  if (type === PD_BATTERY) {
    return {
      kind: 'battery',
      raw: value >>> 0,
      maxVoltage: ((value >>> 20) & 0x3ff) * 50,
      minVoltage: ((value >>> 10) & 0x3ff) * 50,
      maxPower: (value & 0x3ff) * 250,
    };
  }
  if (type === PD_VARIABLE) {
    return {
      kind: 'variable',
      raw: value >>> 0,
      maxVoltage: ((value >>> 20) & 0x3ff) * 50,
      minVoltage: ((value >>> 10) & 0x3ff) * 50,
      maxCurrent: (value & 0x3ff) * 10,
    };
  }
  const subtype = (value >>> 28) & 0x03;
  if (subtype === 0) {
    return {
      kind: 'pps',
      raw: value >>> 0,
      powerLimited: (value & (1 << 27)) !== 0,
      maxVoltage: ((value >>> 17) & 0xff) * 100,
      minVoltage: ((value >>> 8) & 0xff) * 100,
      maxCurrent: (value & 0xff) * 50,
    };
  }
  throw new WireUnsupportedError(
    `unsupported augmented PD PDO subtype ${subtype}`,
    { subtype },
  );
}

/**
 * Encode a Request Data Object.
 *
 * @param {{objectPosition?: number, kind?: 'fixed'|'pps', giveBack?: number,
 *   capabilityMismatch?: boolean, usbCommCapable?: boolean, noUsbSuspend?: boolean,
 *   unchunkedExtended?: boolean, eprCapable?: boolean, operatingCurrent?: number,
 *   maxOperatingCurrent?: number, outputVoltage?: number}} rdo
 * @returns {number}
 */
export function encodePdRdo(rdo) {
  const kind = rdo.kind ?? 'fixed';
  let value = ((rdo.objectPosition ?? 1) & 0x07) << 28;
  value |= ((rdo.giveBack ?? 0) & 0x07) << 25;
  if (rdo.capabilityMismatch) value |= 1 << 24;
  if (rdo.usbCommCapable) value |= 1 << 23;
  if (rdo.noUsbSuspend) value |= 1 << 22;
  if (rdo.unchunkedExtended) value |= 1 << 21;
  if (rdo.eprCapable) value |= 1 << 20;
  if (kind === 'fixed') {
    value |= (pdUnits(rdo.operatingCurrent, 10, 'operatingCurrent') & 0x3ff) << 10;
    value |= pdUnits(rdo.maxOperatingCurrent, 10, 'maxOperatingCurrent') & 0x3ff;
  } else if (kind === 'pps') {
    value |= (pdUnits(rdo.outputVoltage, 20, 'outputVoltage') & 0x7ff) << 9;
    value |= pdUnits(rdo.operatingCurrent, 50, 'operatingCurrent') & 0x7f;
  } else {
    throw new WireUnsupportedError(`unsupported PD RDO kind ${kind}`, { kind });
  }
  return value >>> 0;
}

/**
 * Decode a Request Data Object.
 * @param {number} value
 * @param {{kind?: 'fixed'|'pps'}} [opts]
 */
export function decodePdRdo(value, opts = {}) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`PD RDO must be a 32-bit unsigned integer (got ${value})`);
  }
  const kind = opts.kind ?? 'fixed';
  const common = {
    raw: value >>> 0,
    objectPosition: (value >>> 28) & 0x07,
    giveBack: (value >>> 25) & 0x07,
    capabilityMismatch: (value & (1 << 24)) !== 0,
    usbCommCapable: (value & (1 << 23)) !== 0,
    noUsbSuspend: (value & (1 << 22)) !== 0,
    unchunkedExtended: (value & (1 << 21)) !== 0,
    eprCapable: (value & (1 << 20)) !== 0,
  };
  if (kind === 'fixed') {
    return {
      ...common,
      kind: 'fixed',
      operatingCurrent: ((value >>> 10) & 0x3ff) * 10,
      maxOperatingCurrent: (value & 0x3ff) * 10,
    };
  }
  if (kind === 'pps') {
    return {
      ...common,
      kind: 'pps',
      outputVoltage: ((value >>> 9) & 0x7ff) * 20,
      operatingCurrent: (value & 0x7f) * 50,
    };
  }
  throw new WireUnsupportedError(`unsupported PD RDO kind ${kind}`, { kind });
}
