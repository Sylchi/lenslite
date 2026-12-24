/**
 * MIPI wire codecs: CSI-2, DSI/DCS and RFFE.
 *
 * CSI-2 and DSI share the D-PHY low-level protocol: a short packet is a 4-byte
 * header (Data ID, 16-bit word count/data field, 8-bit Hamming ECC) and a long
 * packet adds a payload and a 16-bit CRC-16/CCITT packet footer. The ECC is the
 * SECDED code used by the CSI-2 specification; the generator equations below
 * are the published `header_ecc.v` parity equations. A single-bit header error
 * is corrected, while two-bit errors are reported as uncorrectable.
 *
 * Pixel packers implement the RAW10/RAW12/RAW14 packing exactly as described by
 * the CSI-2 specification (and by Android's `ImageFormat` documentation):
 *
 *   RAW10: 4 pixels -> 5 bytes (four MSB bytes + one 2-bit LSB byte)
 *   RAW12: 2 pixels -> 3 bytes (two MSB bytes + one 4-bit LSB byte)
 *   RAW14: 4 pixels -> 7 bytes (four MSB bytes + six packed LSB bits each)
 *
 * RFFE frames are modelled at the frame level: a 13-bit command frame (4-bit
 * slave address, 8-bit command, odd parity) and 9-bit data/address frames
 * (8 bits plus odd parity). A register-file device model is included.
 */

import { concatBytes, toBytes } from '../stdlib/bytes.js';
import { crc16Mipi } from './crc.js';
import { WireFormatError, WireProtocolError, WireUnsupportedError } from '../errors.js';

// ---------------------------------------------------------------------------
// Shared MIPI header ECC (CSI-2 and DSI)
// ---------------------------------------------------------------------------

function bit(value, index) {
  return (value >>> index) & 1;
}

/**
 * Compute the MIPI D-PHY 8-bit header ECC over the first 24 header bits.
 *
 * `header24` is `dataId | (wordCountLow << 8) | (wordCountHigh << 16)`; in
 * other words bit 0 is the least-significant bit of the Data ID, exactly as it
 * appears on the wire. ECC bits 7 and 6 are zero.
 *
 * @param {number} header24
 * @returns {number}
 */
export function csi2Ecc(header24) {
  if (!Number.isInteger(header24) || header24 < 0 || header24 > 0xffffff) {
    throw new RangeError(`MIPI header ECC needs a 24-bit value (got ${header24})`);
  }
  let ecc = 0;
  ecc |= (bit(header24, 10) ^ bit(header24, 11) ^ bit(header24, 12) ^
    bit(header24, 13) ^ bit(header24, 14) ^ bit(header24, 15) ^
    bit(header24, 16) ^ bit(header24, 17) ^ bit(header24, 18) ^
    bit(header24, 19) ^ bit(header24, 21) ^ bit(header24, 22) ^
    bit(header24, 23)) << 5;
  ecc |= (bit(header24, 4) ^ bit(header24, 5) ^ bit(header24, 6) ^
    bit(header24, 7) ^ bit(header24, 8) ^ bit(header24, 9) ^
    bit(header24, 16) ^ bit(header24, 17) ^ bit(header24, 18) ^
    bit(header24, 19) ^ bit(header24, 20) ^ bit(header24, 22) ^
    bit(header24, 23)) << 4;
  ecc |= (bit(header24, 1) ^ bit(header24, 2) ^ bit(header24, 3) ^
    bit(header24, 7) ^ bit(header24, 8) ^ bit(header24, 9) ^
    bit(header24, 13) ^ bit(header24, 14) ^ bit(header24, 15) ^
    bit(header24, 19) ^ bit(header24, 20) ^ bit(header24, 21) ^
    bit(header24, 23)) << 3;
  ecc |= (bit(header24, 0) ^ bit(header24, 2) ^ bit(header24, 3) ^
    bit(header24, 5) ^ bit(header24, 6) ^ bit(header24, 9) ^
    bit(header24, 11) ^ bit(header24, 12) ^ bit(header24, 15) ^
    bit(header24, 18) ^ bit(header24, 20) ^ bit(header24, 21) ^
    bit(header24, 22)) << 2;
  ecc |= (bit(header24, 0) ^ bit(header24, 1) ^ bit(header24, 3) ^
    bit(header24, 4) ^ bit(header24, 6) ^ bit(header24, 8) ^
    bit(header24, 10) ^ bit(header24, 12) ^ bit(header24, 14) ^
    bit(header24, 17) ^ bit(header24, 20) ^ bit(header24, 21) ^
    bit(header24, 22) ^ bit(header24, 23)) << 1;
  ecc |= bit(header24, 0) ^ bit(header24, 1) ^ bit(header24, 2) ^
    bit(header24, 4) ^ bit(header24, 5) ^ bit(header24, 7) ^
    bit(header24, 10) ^ bit(header24, 11) ^ bit(header24, 13) ^
    bit(header24, 16) ^ bit(header24, 20) ^ bit(header24, 21) ^
    bit(header24, 22) ^ bit(header24, 23);
  return ecc & 0xff;
}

/** Alias used by the DSI code paths; DSI uses the same header ECC. */
export const mipiHeaderEcc = csi2Ecc;

function popcount8(value) {
  let count = 0;
  for (let v = value & 0xff; v; v >>= 1) count += v & 1;
  return count;
}

/**
 * Validate and, when possible, correct a 4-byte MIPI header.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {{valid: boolean, corrected: boolean, uncorrectable: boolean,
 *   header24: number, dataId: number, virtualChannel: number,
 *   dataType: number, wordCount: number, ecc: number, receivedEcc: number}}
 */
export function csi2CheckHeader(input) {
  const bytes = toBytes(input);
  if (bytes.length < 4) {
    throw new WireFormatError(`MIPI header is 4 bytes (got ${bytes.length})`, {
      offset: bytes.length,
    });
  }
  let header24 = bytes[0] | (bytes[1] << 8) | (bytes[2] << 16);
  const receivedEcc = bytes[3] & 0xff;
  const expected = csi2Ecc(header24);
  if (expected === receivedEcc) {
    return {
      valid: true,
      corrected: false,
      uncorrectable: false,
      header24,
      dataId: header24 & 0xff,
      virtualChannel: (header24 >> 6) & 0x03,
      dataType: header24 & 0x3f,
      wordCount: (header24 >> 8) & 0xffff,
      ecc: expected,
      receivedEcc,
    };
  }

  // One flipped data bit: the recomputed ECC must match the received ECC.
  const candidates = [];
  for (let i = 0; i < 24; i++) {
    const candidate = header24 ^ (1 << i);
    if (csi2Ecc(candidate) === receivedEcc) candidates.push(candidate);
  }
  if (candidates.length === 1) {
    header24 = candidates[0];
    return {
      valid: true,
      corrected: true,
      uncorrectable: false,
      header24,
      dataId: header24 & 0xff,
      virtualChannel: (header24 >> 6) & 0x03,
      dataType: header24 & 0x3f,
      wordCount: (header24 >> 8) & 0xffff,
      ecc: csi2Ecc(header24),
      receivedEcc,
    };
  }

  // One flipped ECC bit. Bits 6 and 7 are unused and normally zero, but a
  // single flipped bit anywhere in the ECC byte is still correctable.
  if (popcount8(expected ^ receivedEcc) === 1) {
    return {
      valid: true,
      corrected: true,
      uncorrectable: false,
      header24,
      dataId: header24 & 0xff,
      virtualChannel: (header24 >> 6) & 0x03,
      dataType: header24 & 0x3f,
      wordCount: (header24 >> 8) & 0xffff,
      ecc: expected,
      receivedEcc,
    };
  }

  return {
    valid: false,
    corrected: false,
    uncorrectable: true,
    header24,
    dataId: header24 & 0xff,
    virtualChannel: (header24 >> 6) & 0x03,
    dataType: header24 & 0x3f,
    wordCount: (header24 >> 8) & 0xffff,
    ecc: expected,
    receivedEcc,
  };
}

// ---------------------------------------------------------------------------
// CSI-2
// ---------------------------------------------------------------------------

export const CSI2_DATA_TYPE = Object.freeze({
  FRAME_START: 0x00,
  FRAME_END: 0x01,
  LINE_START: 0x02,
  LINE_END: 0x03,
  GENERIC_SHORT_1: 0x08,
  GENERIC_SHORT_2: 0x09,
  GENERIC_SHORT_3: 0x0a,
  GENERIC_SHORT_4: 0x0b,
  GENERIC_SHORT_5: 0x0c,
  GENERIC_SHORT_6: 0x0d,
  GENERIC_SHORT_7: 0x0e,
  GENERIC_SHORT_8: 0x0f,
  NULL: 0x10,
  BLANK: 0x11,
  EMBEDDED_8: 0x12,
  YUV420_8_LEGACY: 0x18,
  YUV420_8: 0x19,
  YUV420_10: 0x1a,
  YUV422_8: 0x1e,
  YUV422_10: 0x1f,
  RGB444: 0x20,
  RGB555: 0x21,
  RGB565: 0x22,
  RGB666: 0x23,
  RGB888: 0x24,
  RAW6: 0x28,
  RAW7: 0x29,
  RAW8: 0x2a,
  RAW10: 0x2b,
  RAW12: 0x2c,
  RAW14: 0x2d,
  RAW16: 0x2e,
  RAW20: 0x2f,
  USER_DEFINED_1: 0x30,
  USER_DEFINED_2: 0x31,
  USER_DEFINED_3: 0x32,
  USER_DEFINED_4: 0x33,
  USER_DEFINED_5: 0x34,
  USER_DEFINED_6: 0x35,
  USER_DEFINED_7: 0x36,
  USER_DEFINED_8: 0x37,
});

const CSI2_DATA_TYPE_NAMES = new Map(
  Object.entries(CSI2_DATA_TYPE).map(([name, value]) => [value, name]),
);

/** @param {number} dataType @returns {string} */
export function csi2DataTypeName(dataType) {
  if (dataType >= 0x00 && dataType <= 0x07) {
    return ['Frame Start', 'Frame End', 'Line Start', 'Line End'][dataType] ??
      CSI2_DATA_TYPE_NAMES.get(dataType) ?? `short-0x${dataType.toString(16)}`;
  }
  return CSI2_DATA_TYPE_NAMES.get(dataType) ?? `0x${dataType.toString(16).padStart(2, '0')}`;
}

/** @param {number} dataType */
export function isCsi2LongDataType(dataType) {
  return dataType >= 0x10;
}

function encodeMipiHeader(virtualChannel, dataType, wordCount) {
  if (!Number.isInteger(virtualChannel) || virtualChannel < 0 || virtualChannel > 3) {
    throw new RangeError(`MIPI virtual channel must be 0..3 (got ${virtualChannel})`);
  }
  if (!Number.isInteger(dataType) || dataType < 0 || dataType > 0x3f) {
    throw new RangeError(`MIPI data type must be 0..0x3f (got ${dataType})`);
  }
  if (!Number.isInteger(wordCount) || wordCount < 0 || wordCount > 0xffff) {
    throw new RangeError(`MIPI word count must be 0..0xffff (got ${wordCount})`);
  }
  const dataId = (virtualChannel << 6) | dataType;
  const header24 = dataId | (wordCount << 8);
  const out = new Uint8Array(4);
  out[0] = dataId;
  out[1] = wordCount & 0xff;
  out[2] = (wordCount >> 8) & 0xff;
  out[3] = csi2Ecc(header24);
  return out;
}

/**
 * Encode a CSI-2 short packet (4 bytes). `data` is a 16-bit data field; it can
 * be supplied as a number or as a two-byte array.
 *
 * @param {{virtualChannel?: number, dataType: number, data?: number|Uint8Array|number[]}} packet
 * @returns {Uint8Array}
 */
export function encodeCsi2ShortPacket(packet) {
  if (packet.dataType === undefined) {
    throw new WireFormatError('CSI-2 short packet needs a dataType', { field: 'dataType' });
  }
  let value;
  if (typeof packet.data === 'number') value = packet.data;
  else {
    const bytes = toBytes(packet.data ?? [0, 0]);
    if (bytes.length > 2) {
      throw new WireFormatError(`CSI-2 short packet field is 2 bytes (got ${bytes.length})`, {
        field: 'data',
      });
    }
    value = (bytes[0] ?? 0) | ((bytes[1] ?? 0) << 8);
  }
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new RangeError(`CSI-2 short packet field must be 16 bits (got ${value})`);
  }
  return encodeMipiHeader(packet.virtualChannel ?? 0, packet.dataType, value);
}

/**
 * Encode a CSI-2 long packet: header, payload and CRC-16 packet footer.
 *
 * @param {{virtualChannel?: number, dataType: number, data?: Uint8Array|number[],
 *   crc?: boolean}} packet
 * @returns {Uint8Array}
 */
export function encodeCsi2LongPacket(packet) {
  if (packet.dataType === undefined) {
    throw new WireFormatError('CSI-2 long packet needs a dataType', { field: 'dataType' });
  }
  const data = toBytes(packet.data);
  if (data.length > 0xffff) {
    throw new WireFormatError(`CSI-2 payload exceeds 65535 bytes (got ${data.length})`, {
      field: 'data',
    });
  }
  const header = encodeMipiHeader(packet.virtualChannel ?? 0, packet.dataType, data.length);
  if (packet.crc === false) return concatBytes(header, data);
  const crc = crc16Mipi(data);
  return concatBytes(header, data, [crc & 0xff, (crc >> 8) & 0xff]);
}

/**
 * Decode a CSI-2 short or long packet, checking the header ECC and (for long
 * packets) the CRC-16 footer.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @param {{validateCrc?: boolean, correctEcc?: boolean}} [opts]
 */
export function decodeCsi2Packet(input, opts = {}) {
  return decodeMipiPacket(input, isCsi2LongDataType, 'CSI-2', opts);
}

function decodeMipiPacket(input, isLongType, protocol, opts = {}) {
  const bytes = toBytes(input);
  if (bytes.length < 4) {
    throw new WireFormatError(`${protocol} packet is at least 4 bytes (got ${bytes.length})`, {
      offset: bytes.length,
    });
  }
  const check = csi2CheckHeader(bytes.slice(0, 4));
  if (!check.valid) {
    throw new WireProtocolError(`${protocol} header ECC has an uncorrectable two-bit error`, {
      expected: check.ecc,
      actual: check.receivedEcc,
    });
  }
  if (check.corrected && opts.correctEcc === false) {
    throw new WireProtocolError(`${protocol} header ECC has a correctable one-bit error`, {
      expected: check.ecc,
      actual: check.receivedEcc,
    });
  }
  const dataType = check.dataType;
  const wordCount = check.wordCount;
  if (!isLongType(dataType)) {
    if (bytes.length !== 4) {
      throw new WireFormatError(`${protocol} short packet is 4 bytes (got ${bytes.length})`, {
        offset: 4,
      });
    }
    return {
      kind: 'short',
      virtualChannel: check.virtualChannel,
      dataType,
      dataTypeName: csi2DataTypeName(dataType),
      wordCount,
      data: Uint8Array.from([wordCount & 0xff, (wordCount >> 8) & 0xff]),
      ecc: check.ecc,
      receivedEcc: check.receivedEcc,
      corrected: check.corrected,
    };
  }
  const total = 4 + wordCount + 2;
  if (bytes.length < total) {
    throw new WireFormatError(
      `${protocol} long packet needs ${total} bytes (got ${bytes.length})`,
      { offset: bytes.length, field: 'wordCount' },
    );
  }
  if (bytes.length > total) {
    throw new WireFormatError(
      `${protocol} long packet has ${bytes.length - total} trailing bytes`,
      { offset: total },
    );
  }
  const payload = bytes.slice(4, 4 + wordCount);
  const crc = bytes[4 + wordCount] | (bytes[5 + wordCount] << 8);
  const computed = crc16Mipi(payload);
  if (opts.validateCrc !== false && crc !== computed) {
    throw new WireProtocolError(
      `${protocol} CRC-16 mismatch: computed 0x${computed.toString(16)} but packet carries 0x${crc.toString(16)}`,
      { expected: computed, actual: crc, offset: 4 + wordCount },
    );
  }
  return {
    kind: 'long',
    virtualChannel: check.virtualChannel,
    dataType,
    dataTypeName: csi2DataTypeName(dataType),
    wordCount,
    data: payload,
    crc,
    computedCrc: computed,
    crcValid: crc === computed,
    ecc: check.ecc,
    receivedEcc: check.receivedEcc,
    corrected: check.corrected,
  };
}

// ---------------------------------------------------------------------------
// RAW pixel packing
// ---------------------------------------------------------------------------

function normalisePixels(pixels, max, group) {
  const values = typeof pixels === 'number' ? [pixels] : Array.from(pixels ?? []);
  if (values.length === 0) return values;
  if (values.length % group !== 0) {
    throw new WireFormatError(`RAW packing needs a multiple of ${group} pixels (got ${values.length})`, {
      field: 'pixels',
    });
  }
  for (let i = 0; i < values.length; i++) {
    if (!Number.isInteger(values[i]) || values[i] < 0 || values[i] > max) {
      throw new WireFormatError(`RAW pixel ${i} is outside 0..${max}`, { field: 'pixels' });
    }
  }
  return values;
}

/** Pack 10-bit pixels (4 pixels -> 5 bytes). */
export function packRaw10(pixels) {
  const values = normalisePixels(pixels, 0x3ff, 4);
  const out = new Uint8Array((values.length / 4) * 5);
  for (let i = 0, o = 0; i < values.length; i += 4, o += 5) {
    const [p0, p1, p2, p3] = values.slice(i, i + 4);
    out[o] = p0 >> 2;
    out[o + 1] = p1 >> 2;
    out[o + 2] = p2 >> 2;
    out[o + 3] = p3 >> 2;
    out[o + 4] = ((p0 & 0x03) << 6) | ((p1 & 0x03) << 4) |
      ((p2 & 0x03) << 2) | (p3 & 0x03);
  }
  return out;
}

/** Unpack RAW10 bytes (5 bytes -> 4 pixels). */
export function unpackRaw10(input) {
  const bytes = toBytes(input);
  if (bytes.length % 5 !== 0) {
    throw new WireFormatError(`RAW10 data must be a multiple of 5 bytes (got ${bytes.length})`, {
      offset: bytes.length,
    });
  }
  const out = new Array((bytes.length / 5) * 4);
  for (let i = 0, o = 0; i < bytes.length; i += 5, o += 4) {
    const lsb = bytes[i + 4];
    out[o] = (bytes[i] << 2) | ((lsb >> 6) & 0x03);
    out[o + 1] = (bytes[i + 1] << 2) | ((lsb >> 4) & 0x03);
    out[o + 2] = (bytes[i + 2] << 2) | ((lsb >> 2) & 0x03);
    out[o + 3] = (bytes[i + 3] << 2) | (lsb & 0x03);
  }
  return out;
}

/** Pack 12-bit pixels (2 pixels -> 3 bytes). */
export function packRaw12(pixels) {
  const values = normalisePixels(pixels, 0xfff, 2);
  const out = new Uint8Array((values.length / 2) * 3);
  for (let i = 0, o = 0; i < values.length; i += 2, o += 3) {
    const [p0, p1] = values.slice(i, i + 2);
    out[o] = p0 >> 4;
    out[o + 1] = p1 >> 4;
    out[o + 2] = ((p0 & 0x0f) << 4) | (p1 & 0x0f);
  }
  return out;
}

/** Unpack RAW12 bytes (3 bytes -> 2 pixels). */
export function unpackRaw12(input) {
  const bytes = toBytes(input);
  if (bytes.length % 3 !== 0) {
    throw new WireFormatError(`RAW12 data must be a multiple of 3 bytes (got ${bytes.length})`, {
      offset: bytes.length,
    });
  }
  const out = new Array((bytes.length / 3) * 2);
  for (let i = 0, o = 0; i < bytes.length; i += 3, o += 2) {
    out[o] = (bytes[i] << 4) | ((bytes[i + 2] >> 4) & 0x0f);
    out[o + 1] = (bytes[i + 1] << 4) | (bytes[i + 2] & 0x0f);
  }
  return out;
}

/** Pack 14-bit pixels (4 pixels -> 7 bytes). */
export function packRaw14(pixels) {
  const values = normalisePixels(pixels, 0x3fff, 4);
  const out = new Uint8Array((values.length / 4) * 7);
  for (let i = 0, o = 0; i < values.length; i += 4, o += 7) {
    const [p0, p1, p2, p3] = values.slice(i, i + 4);
    out[o] = p0 >> 6;
    out[o + 1] = p1 >> 6;
    out[o + 2] = p2 >> 6;
    out[o + 3] = p3 >> 6;
    out[o + 4] = (p0 & 0x3f) | (((p1 >> 4) & 0x03) << 6);
    out[o + 5] = (p1 & 0x0f) | (((p2 >> 2) & 0x0f) << 4);
    out[o + 6] = (p2 & 0x03) | ((p3 & 0x3f) << 2);
  }
  return out;
}

/** Unpack RAW14 bytes (7 bytes -> 4 pixels). */
export function unpackRaw14(input) {
  const bytes = toBytes(input);
  if (bytes.length % 7 !== 0) {
    throw new WireFormatError(`RAW14 data must be a multiple of 7 bytes (got ${bytes.length})`, {
      offset: bytes.length,
    });
  }
  const out = new Array((bytes.length / 7) * 4);
  for (let i = 0, o = 0; i < bytes.length; i += 7, o += 4) {
    out[o] = (bytes[i] << 6) | (bytes[i + 4] & 0x3f);
    out[o + 1] = (bytes[i + 1] << 6) | (((bytes[i + 4] >> 6) & 0x03) << 4) |
      (bytes[i + 5] & 0x0f);
    out[o + 2] = (bytes[i + 2] << 6) | (((bytes[i + 5] >> 4) & 0x0f) << 2) |
      (bytes[i + 6] & 0x03);
    out[o + 3] = (bytes[i + 3] << 6) | ((bytes[i + 6] >> 2) & 0x3f);
  }
  return out;
}

// ---------------------------------------------------------------------------
// DSI / DCS
// ---------------------------------------------------------------------------

export const DSI_DATA_TYPE = Object.freeze({
  V_SYNC_START: 0x01,
  V_SYNC_END: 0x11,
  H_SYNC_START: 0x21,
  H_SYNC_END: 0x31,
  END_OF_TRANSMISSION: 0x08,
  COLOR_MODE_OFF: 0x02,
  COLOR_MODE_ON: 0x12,
  SHUTDOWN_PERIPHERAL: 0x22,
  TURN_ON_PERIPHERAL: 0x32,
  GENERIC_SHORT_WRITE_0: 0x03,
  GENERIC_SHORT_WRITE_1: 0x13,
  GENERIC_SHORT_WRITE_2: 0x23,
  GENERIC_SHORT_READ_0: 0x04,
  GENERIC_SHORT_READ_1: 0x14,
  GENERIC_SHORT_READ_2: 0x24,
  DCS_SHORT_WRITE_0: 0x05,
  DCS_SHORT_WRITE_1: 0x15,
  DCS_READ_0: 0x06,
  DCS_READ_1: 0x16,
  SET_MAX_RETURN_PACKET_SIZE: 0x37,
  NULL_PACKET: 0x09,
  BLANKING_PACKET: 0x19,
  GENERIC_LONG_WRITE: 0x29,
  DCS_LONG_WRITE: 0x39,
  GENERIC_LONG_READ: 0x1a,
  DCS_LONG_READ: 0x1c,
  PACKED_PIXEL_STREAM_16: 0x0e,
  PACKED_PIXEL_STREAM_18: 0x1e,
  LOOSELY_PACKED_PIXEL_STREAM_18: 0x2e,
  PACKED_PIXEL_STREAM_24: 0x3e,
});

const DSI_DATA_TYPE_NAMES = new Map(
  Object.entries(DSI_DATA_TYPE).map(([name, value]) => [value, name]),
);

const DSI_LONG_TYPES = new Set([
  0x09, 0x19, 0x29, 0x39,
  0x0a, 0x1a, 0x2a, 0x3a,
  0x0b, 0x1b, 0x2b, 0x3b,
  0x0c, 0x1c, 0x2c, 0x3c,
  0x0d, 0x1d, 0x3d,
  0x0e, 0x1e, 0x2e, 0x3e,
]);

/** @param {number} dataType @returns {string} */
export function dsiDataTypeName(dataType) {
  return DSI_DATA_TYPE_NAMES.get(dataType) ?? `0x${dataType.toString(16).padStart(2, '0')}`;
}

/** @param {number} dataType */
export function isDsiLongDataType(dataType) {
  return DSI_LONG_TYPES.has(dataType);
}

/**
 * Encode a DSI packet. Short packets carry at most two data bytes; long packets
 * carry a payload and the CRC-16 footer.
 *
 * @param {{virtualChannel?: number, dataType: number,
 *   data?: number|Uint8Array|number[], crc?: boolean}} packet
 * @returns {Uint8Array}
 */
export function encodeDsiPacket(packet) {
  if (packet.dataType === undefined) {
    throw new WireFormatError('DSI packet needs a dataType', { field: 'dataType' });
  }
  if (isDsiLongDataType(packet.dataType)) {
    return encodeCsi2LongPacket(packet);
  }
  if (typeof packet.data === 'number') {
    return encodeCsi2ShortPacket(packet);
  }
  const data = toBytes(packet.data);
  if (data.length > 2) {
    throw new WireFormatError(
      `DSI short packet carries at most 2 bytes (got ${data.length}); use a long packet`,
      { field: 'data' },
    );
  }
  return encodeCsi2ShortPacket({
    virtualChannel: packet.virtualChannel,
    dataType: packet.dataType,
    data: [data[0] ?? 0, data[1] ?? 0],
  });
}

/**
 * Decode a DSI packet. The packet kind is determined from its data type.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @param {{validateCrc?: boolean, correctEcc?: boolean}} [opts]
 */
export function decodeDsiPacket(input, opts = {}) {
  const bytes = toBytes(input);
  if (bytes.length < 4) {
    throw new WireFormatError(`DSI packet is at least 4 bytes (got ${bytes.length})`, {
      offset: bytes.length,
    });
  }
  const decoded = decodeMipiPacket(input, isDsiLongDataType, 'DSI', opts);
  return { ...decoded, dataTypeName: dsiDataTypeName(decoded.dataType) };
}

/**
 * Encode a DCS command. Commands with 0 or 1 parameter use the DCS short-write
 * data types; longer commands use DCS long write.
 *
 * @param {number} command
 * @param {number[]|Uint8Array} [parameters]
 * @param {{virtualChannel?: number}} [opts]
 * @returns {Uint8Array}
 */
export function encodeDcsCommand(command, parameters = [], opts = {}) {
  if (!Number.isInteger(command) || command < 0 || command > 0xff) {
    throw new RangeError(`DCS command must be a byte (got ${command})`);
  }
  const params = toBytes(parameters);
  if (params.length <= 1) {
    return encodeDsiPacket({
      virtualChannel: opts.virtualChannel,
      dataType: params.length === 0
        ? DSI_DATA_TYPE.DCS_SHORT_WRITE_0
        : DSI_DATA_TYPE.DCS_SHORT_WRITE_1,
      data: [command, params[0] ?? 0],
    });
  }
  return encodeDsiPacket({
    virtualChannel: opts.virtualChannel,
    dataType: DSI_DATA_TYPE.DCS_LONG_WRITE,
    data: concatBytes([command], params),
  });
}

/**
 * Decode a DCS command packet into `{command, parameters, long}`.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @param {{validateCrc?: boolean}} [opts]
 */
export function decodeDcsCommand(input, opts = {}) {
  const packet = decodeDsiPacket(input, opts);
  if (packet.dataType === DSI_DATA_TYPE.DCS_SHORT_WRITE_0) {
    return { command: packet.data[0], parameters: [], long: false, packet };
  }
  if (packet.dataType === DSI_DATA_TYPE.DCS_SHORT_WRITE_1) {
    return {
      command: packet.data[0],
      parameters: packet.data.length > 1 ? [packet.data[1]] : [],
      long: false,
      packet,
    };
  }
  if (packet.dataType === DSI_DATA_TYPE.DCS_LONG_WRITE) {
    if (packet.data.length === 0) {
      throw new WireFormatError('DCS long write packet has no command byte', { offset: 4 });
    }
    return {
      command: packet.data[0],
      parameters: [...packet.data.slice(1)],
      long: true,
      packet,
    };
  }
  throw new WireUnsupportedError(
    `DSI data type ${packet.dataTypeName} is not a DCS write command`,
    { dataType: packet.dataType },
  );
}

/**
 * Small command-mode DSI display model. It tracks the DCS power, address-window,
 * pixel-format and brightness state and accepts memory writes into a flat
 * frame buffer.
 */
export class DsiDisplay {
  constructor(opts = {}) {
    this.width = opts.width ?? 640;
    this.height = opts.height ?? 480;
    this.bpp = opts.bpp ?? 3;
    this.framebuffer = new Uint8Array(this.width * this.height * this.bpp);
    this.displayOn = false;
    this.sleeping = false;
    this.pixelFormat = 0x70;
    this.brightness = 0;
    this.columnStart = 0;
    this.columnEnd = this.width - 1;
    this.pageStart = 0;
    this.pageEnd = this.height - 1;
    this.addressX = 0;
    this.addressY = 0;
    this.checksum = opts.checksum ?? true;
  }

  _writePixels(data) {
    let offset = 0;
    while (offset < data.length) {
      const target = (this.addressY * this.width + this.addressX) * this.bpp;
      const available = Math.min(this.bpp, data.length - offset, this.framebuffer.length - target);
      if (available <= 0) break;
      this.framebuffer.set(data.slice(offset, offset + available), Math.max(0, target));
      offset += available;
      this.addressX += 1;
      if (this.addressX > this.columnEnd) {
        this.addressX = this.columnStart;
        this.addressY += 1;
        if (this.addressY > this.pageEnd) break;
      }
    }
    return offset;
  }

  /**
   * Process one or more DSI packets.
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]|Array<Uint8Array>} input
   * @returns {{commands: Array<Record<string, any>>, pixelsWritten: number}}
   */
  write(input) {
    const packets = Array.isArray(input) && !(input instanceof Uint8Array) ? input : [input];
    const commands = [];
    let pixelsWritten = 0;
    for (const raw of packets) {
      const packet = decodeDsiPacket(raw, { validateCrc: this.checksum });
      let command = null;
      let parameters = [];
      if (packet.dataType === DSI_DATA_TYPE.DCS_SHORT_WRITE_0 ||
          packet.dataType === DSI_DATA_TYPE.DCS_SHORT_WRITE_1 ||
          packet.dataType === DSI_DATA_TYPE.DCS_LONG_WRITE) {
        const dcs = decodeDcsCommand(raw, { validateCrc: this.checksum });
        command = dcs.command;
        parameters = dcs.parameters;
        this._applyDcs(command, parameters);
      } else if (packet.dataType === DSI_DATA_TYPE.GENERIC_LONG_WRITE) {
        parameters = [...packet.data];
      } else if (packet.dataType === DSI_DATA_TYPE.GENERIC_SHORT_WRITE_0 ||
          packet.dataType === DSI_DATA_TYPE.GENERIC_SHORT_WRITE_1 ||
          packet.dataType === DSI_DATA_TYPE.GENERIC_SHORT_WRITE_2) {
        parameters = [...packet.data];
      }
      if (command === 0x2c && packet.dataType === DSI_DATA_TYPE.DCS_LONG_WRITE) {
        pixelsWritten += this._writePixels(packet.data.slice(1));
      }
      commands.push({ command, parameters, packet });
    }
    return { commands, pixelsWritten };
  }

  _applyDcs(command, parameters) {
    switch (command) {
      case 0x01:
        Object.assign(this, {
          displayOn: false,
          sleeping: false,
          brightness: 0,
          columnStart: 0,
          columnEnd: this.width - 1,
          pageStart: 0,
          pageEnd: this.height - 1,
          addressX: 0,
          addressY: 0,
        });
        break;
      case 0x10:
        this.sleeping = true;
        this.displayOn = false;
        break;
      case 0x11:
        this.sleeping = false;
        break;
      case 0x28:
        this.displayOn = false;
        break;
      case 0x29:
        this.displayOn = true;
        break;
      case 0x2a:
        if (parameters.length >= 4) {
          this.columnStart = (parameters[0] << 8) | parameters[1];
          this.columnEnd = (parameters[2] << 8) | parameters[3];
          this.addressX = this.columnStart;
        }
        break;
      case 0x2b:
        if (parameters.length >= 4) {
          this.pageStart = (parameters[0] << 8) | parameters[1];
          this.pageEnd = (parameters[2] << 8) | parameters[3];
          this.addressY = this.pageStart;
        }
        break;
      case 0x2c:
        this.addressX = this.columnStart;
        this.addressY = this.pageStart;
        break;
      case 0x3a:
        if (parameters.length >= 1) this.pixelFormat = parameters[0];
        break;
      case 0x51:
        if (parameters.length >= 1) this.brightness = parameters[0];
        break;
      case 0x53:
        if (parameters.length >= 1) this.displayOn = (parameters[0] & 0x20) !== 0;
        break;
      default:
        break;
    }
  }
}

// ---------------------------------------------------------------------------
// RFFE
// ---------------------------------------------------------------------------

/** Odd parity over the eight data bits (total number of ones is odd). */
export function rffeParity(value) {
  return (popcount8(value) & 1) ^ 1;
}

/**
 * Encode a 13-bit RFFE command frame: 4-bit slave address, 8-bit command,
 * odd-parity bit.
 *
 * @param {number} slaveAddress
 * @param {number} command
 * @returns {{kind: 'command', slaveAddress: number, command: number,
 *   parity: number, bits: number[], value: number}}
 */
export function encodeRffeCommandFrame(slaveAddress, command) {
  if (!Number.isInteger(slaveAddress) || slaveAddress < 0 || slaveAddress > 0x0f) {
    throw new RangeError(`RFFE slave address must be 0..15 (got ${slaveAddress})`);
  }
  if (!Number.isInteger(command) || command < 0 || command > 0xff) {
    throw new RangeError(`RFFE command must be a byte (got ${command})`);
  }
  const parity = rffeParity(command);
  const bits = [];
  for (let i = 3; i >= 0; i--) bits.push((slaveAddress >> i) & 1);
  for (let i = 7; i >= 0; i--) bits.push((command >> i) & 1);
  bits.push(parity);
  return {
    kind: 'command',
    slaveAddress,
    command,
    parity,
    bits,
    value: (slaveAddress << 9) | (command << 1) | parity,
  };
}

/**
 * Encode a 9-bit RFFE data or address frame.
 * @param {number} value
 */
export function encodeRffeDataFrame(value) {
  if (!Number.isInteger(value) || value < 0 || value > 0xff) {
    throw new RangeError(`RFFE data frame must be a byte (got ${value})`);
  }
  const parity = rffeParity(value);
  const bits = [];
  for (let i = 7; i >= 0; i--) bits.push((value >> i) & 1);
  bits.push(parity);
  return { kind: 'data', data: value, parity, bits, value };
}

/** @param {number[]|Uint8Array} bits */
export function decodeRffeCommandFrame(bits) {
  if (bits.length !== 13) {
    throw new WireFormatError(`RFFE command frame is 13 bits (got ${bits.length})`, {
      offset: bits.length,
    });
  }
  let value = 0;
  for (const raw of bits) value = (value << 1) | (raw & 1);
  const parity = value & 1;
  const command = (value >> 1) & 0xff;
  const slaveAddress = (value >> 9) & 0x0f;
  if (parity !== rffeParity(command)) {
    throw new WireProtocolError('RFFE command frame parity is wrong', {
      expected: rffeParity(command),
      actual: parity,
    });
  }
  return { kind: 'command', slaveAddress, command, parity, bits: [...bits], value };
}

/** @param {number[]|Uint8Array} bits */
export function decodeRffeDataFrame(bits) {
  if (bits.length !== 9) {
    throw new WireFormatError(`RFFE data frame is 9 bits (got ${bits.length})`, {
      offset: bits.length,
    });
  }
  let value = 0;
  for (const raw of bits) value = (value << 1) | (raw & 1);
  const parity = value & 1;
  const data = (value >> 1) & 0xff;
  if (parity !== rffeParity(data)) {
    throw new WireProtocolError('RFFE data frame parity is wrong', {
      expected: rffeParity(data),
      actual: parity,
    });
  }
  return { kind: 'data', data, parity, bits: [...bits], value };
}

export const RFFE_COMMAND = Object.freeze({
  EXTENDED_REGISTER_WRITE: 0b000,
  EXTENDED_REGISTER_READ: 0b001,
  REGISTER_WRITE: 0b010,
  REGISTER_READ: 0b011,
  REGISTER_0_WRITE: 0b1,
});

/** Register-write command frame plus one data frame per byte. */
export function encodeRffeRegisterWrite(slaveAddress, register, data) {
  if (!Number.isInteger(register) || register < 0 || register > 0x1f) {
    throw new RangeError(`RFFE register address must be 0..31 (got ${register})`);
  }
  const bytes = toBytes(data);
  const frames = [encodeRffeCommandFrame(
    slaveAddress,
    (RFFE_COMMAND.REGISTER_WRITE << 5) | register,
  )];
  for (const byte of bytes) frames.push(encodeRffeDataFrame(byte));
  return frames;
}

/** Register-read command frame. */
export function encodeRffeRegisterRead(slaveAddress, register) {
  if (!Number.isInteger(register) || register < 0 || register > 0x1f) {
    throw new RangeError(`RFFE register address must be 0..31 (got ${register})`);
  }
  return [encodeRffeCommandFrame(
    slaveAddress,
    (RFFE_COMMAND.REGISTER_READ << 5) | register,
  )];
}

/**
 * Register 0 write. The command code is `1xxxxxxx`, with the low seven bits
 * carrying the value.
 */
export function encodeRffeRegister0Write(slaveAddress, value) {
  if (!Number.isInteger(value) || value < 0 || value > 0x7f) {
    throw new RangeError(`RFFE register 0 value must be 0..127 (got ${value})`);
  }
  return [encodeRffeCommandFrame(slaveAddress, 0x80 | value)];
}


/** Concatenate RFFE frames into one bit stream. */
export function encodeRffeSequence(frames) {
  const bits = [];
  for (const frame of frames) bits.push(...frame.bits);
  return bits;
}

/** Split a bit stream into explicitly typed RFFE frames. */
export function decodeRffeSequence(bits, frameKinds) {
  let offset = 0;
  const frames = [];
  for (const kind of frameKinds) {
    const width = kind === 'command' ? 13 : 9;
    if (offset + width > bits.length) {
      throw new WireFormatError('RFFE bit stream is truncated', { offset });
    }
    const slice = Array.from(bits.slice(offset, offset + width));
    frames.push(kind === 'command'
      ? decodeRffeCommandFrame(slice)
      : decodeRffeDataFrame(slice));
    offset += width;
  }
  if (offset !== bits.length) {
    throw new WireFormatError(`RFFE bit stream has ${bits.length - offset} trailing bits`, {
      offset,
    });
  }
  return frames;
}

/** A slave with a 32-entry register file and a register-0 latch. */
export class RffeDevice {
  constructor(opts = {}) {
    this.slaveAddress = opts.slaveAddress ?? 0;
    this.registers = new Uint8Array(32);
    if (opts.registers) this.registers.set(opts.registers);
    this.register0 = opts.register0 ?? 0;
  }

  writeRegister(register, values) {
    let index = register;
    for (const value of values) {
      if (index >= this.registers.length) break;
      this.registers[index++] = value & 0xff;
    }
    return index - register;
  }

  readRegister(register, count = 1) {
    const out = [];
    for (let index = register; index < register + count && index < this.registers.length; index++) {
      out.push(this.registers[index]);
    }
    return out;
  }
}

/**
 * Transaction-level RFFE bus. Frames are the objects returned by the encoders;
 * writes auto-increment the register address and reads return data frames.
 */
export class RffeBus {
  constructor() {
    this.devices = new Map();
    this.transactions = [];
  }

  add(device) {
    this.devices.set(device.slaveAddress, device);
    return device;
  }

  /** @param {Array<Record<string, any>>} frames */
  transfer(frames) {
    if (!Array.isArray(frames) || frames.length === 0) {
      throw new WireFormatError('RFFE transfer needs at least one frame');
    }
    const command = frames[0];
    if (command.kind !== 'command') {
      throw new WireFormatError('RFFE transfer must begin with a command frame', {
        field: 'kind',
      });
    }
    const targets = command.slaveAddress === 0
      ? [...this.devices.values()]
      : [this.devices.get(command.slaveAddress)].filter(Boolean);
    if (targets.length === 0) {
      throw new WireProtocolError(`no RFFE device at slave address ${command.slaveAddress}`, {
        slaveAddress: command.slaveAddress,
      });
    }

    const code = (command.command >> 5) & 0x07;
    const address = command.command & 0x1f;
    const dataFrames = frames.slice(1).filter((frame) => frame.kind === 'data');
    let response = [];
    let written = 0;

    if ((command.command & 0x80) !== 0) {
      // Register 0 write: 1xxxxxxx.
      for (const device of targets) device.register0 = command.command & 0x7f;
    } else if (code === RFFE_COMMAND.REGISTER_WRITE) {
      const values = dataFrames.map((frame) => frame.data);
      for (const device of targets) written += device.writeRegister(address, values);
    } else if (code === RFFE_COMMAND.REGISTER_READ) {
      const primary = targets[0];
      response = primary.readRegister(address).map((value) => encodeRffeDataFrame(value));
    } else {
      throw new WireUnsupportedError(
        `RFFE command code 0b${code.toString(2).padStart(3, '0')} is not implemented`,
        { command: command.command },
      );
    }

    const transaction = { command, targets, written, response };
    this.transactions.push(transaction);
    return transaction;
  }
}
