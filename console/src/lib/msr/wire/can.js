/**
 * Classical CAN, CAN FD, ISO-TP and UDS codecs.
 *
 * The codec is bit-accurate for the data-link layer: SOF, arbitration, control,
 * data, CRC, delimiter, ACK, EOF and intermission are all produced. Classical
 * CAN uses dynamic bit stuffing and CRC-15 (0x4599); CAN FD adds the ISO
 * 11898-1 fixed-stuff-bit CRC field with the 17- or 21-bit polynomial, the
 * Gray-coded stuff-bit counter and its parity bit.
 *
 * On top of the frame layer:
 *   - `CanFilter` / `CanFilterBank` acceptance filtering;
 *   - `CanBitTiming` from clock/prescaler/segments;
 *   - `CanController` with RX/TX queues and error counters;
 *   - ISO-TP (ISO 15765-2) segmentation and reassembly;
 *   - UDS (ISO 14229) request/response, NRC and DTC helpers.
 *
 * Frames are plain objects so callers can keep application metadata.
 */

import { concatBytes, toBytes } from '../stdlib/bytes.js';
import { WireFormatError, WireProtocolError, WireUnsupportedError } from '../errors.js';

export const CAN_MAX_DATA = 8;
export const CAN_FD_MAX_DATA = 64;

export const CAN_FD_DLC_LENGTHS = Object.freeze([0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 20, 24, 32, 48, 64]);

/** @param {number} dlc @param {boolean} [fd] @returns {number} */
export function canDlcToLength(dlc, fd = false) {
  if (!Number.isInteger(dlc) || dlc < 0 || dlc > 15) {
    throw new RangeError(`CAN DLC must be 0..15 (got ${dlc})`);
  }
  if (!fd) {
    if (dlc > 8) {
      throw new WireFormatError(`classical CAN DLC ${dlc} is reserved`, { field: 'dlc' });
    }
    return dlc;
  }
  return CAN_FD_DLC_LENGTHS[dlc];
}

/** @param {number} length @param {boolean} [fd] @returns {number} */
export function canLengthToDlc(length, fd = false) {
  if (!Number.isInteger(length) || length < 0) {
    throw new RangeError(`CAN data length must be a non-negative integer (got ${length})`);
  }
  if (!fd) {
    if (length > CAN_MAX_DATA) {
      throw new WireFormatError(
        `classical CAN carries at most ${CAN_MAX_DATA} bytes (got ${length})`,
        { field: 'length' },
      );
    }
    return length;
  }
  const index = CAN_FD_DLC_LENGTHS.indexOf(length);
  if (index < 0) {
    throw new WireFormatError(
      `CAN FD length ${length} has no DLC; use one of ${CAN_FD_DLC_LENGTHS.join(', ')}`,
      { field: 'length' },
    );
  }
  return index;
}

/** @param {number} value @param {number} count @param {number[]} out */
function pushMsb(value, count, out) {
  for (let bit = count - 1; bit >= 0; bit--) out.push((value >> bit) & 1);
}

/** @param {number[]} bits @param {number} count @returns {number} */
function readMsb(bits, offset, count) {
  let value = 0;
  for (let i = 0; i < count; i++) value = (value << 1) | (bits[offset + i] & 1);
  return value >>> 0;
}

/**
 * CRC-15/CAN over a bit sequence (MSB-first, init 0, poly 0x4599).
 * @param {number[]|Uint8Array} bits
 * @returns {number}
 */
export function canCrc15(bits) {
  let crc = 0;
  for (const bitValue of bits) {
    const bit = bitValue & 1;
    const next = bit ^ ((crc >> 14) & 1);
    crc = (crc << 1) & 0x7fff;
    if (next) crc ^= 0x4599;
  }
  return crc & 0x7fff;
}

/**
 * CAN FD CRC-17 (payload <= 16 bytes) or CRC-21 (payload > 16 bytes).
 *
 * @param {number[]|Uint8Array} bits
 * @param {boolean} [long] use CRC-21
 * @param {number} [initial] override the ISO initialisation vector
 * @returns {{width: number, value: number}}
 */
export function canFdCrc(bits, long = false, initial) {
  const width = long ? 21 : 17;
  const poly = long ? 0x102899 : 0x1685b;
  const top = 1 << (width - 1);
  const mask = (1 << width) - 1;
  let crc = initial ?? top; // ISO 11898-1 initialisation vector: 10...0
  for (const bitValue of bits) {
    const next = (bitValue & 1) ^ ((crc & top) !== 0 ? 1 : 0);
    crc = (crc << 1) & mask;
    if (next) crc ^= poly;
  }
  return { width, value: crc & mask };
}

/**
 * Apply dynamic CAN bit stuffing to a bit sequence.
 * @param {number[]|Uint8Array} bits
 * @returns {{bits: number[], stuffed: number}}
 */
export function stuffCanBits(bits) {
  const out = [];
  let run = 0;
  let last = -1;
  let stuffed = 0;
  for (const bitValue of bits) {
    const bit = bitValue & 1;
    out.push(bit);
    if (bit === last) run++;
    else {
      last = bit;
      run = 1;
    }
    if (run === 5) {
      const stuff = bit ^ 1;
      out.push(stuff);
      stuffed++;
      last = stuff;
      run = 1;
    }
  }
  return { bits: out, stuffed };
}

/**
 * Remove dynamic CAN bit stuffing.
 * @param {number[]|Uint8Array} bits
 * @param {number} [limit] number of destuffed bits to read
 * @returns {{bits: number[], consumed: number, stuffed: number}}
 */
export function unstuffCanBits(bits, limit = Infinity) {
  const out = [];
  let run = 0;
  let last = -1;
  let stuffed = 0;
  let index = 0;
  while (index < bits.length && out.length < limit) {
    const bit = bits[index++] & 1;
    out.push(bit);
    if (bit === last) run++;
    else {
      last = bit;
      run = 1;
    }
    if (run === 5) {
      if (index >= bits.length) {
        throw new WireFormatError('CAN bit stream ends on a stuff bit', { offset: index });
      }
      const stuff = bits[index++] & 1;
      if (stuff === bit) {
        throw new WireFormatError(
          `CAN stuff bit at ${index - 1} repeats the previous bit`,
          { offset: index - 1, field: 'stuff-bit' },
        );
      }
      stuffed++;
      last = stuff;
      run = 1;
    }
  }
  return { bits: out, consumed: index, stuffed };
}

/** @param {Record<string, any>} frame */
function normaliseFrame(frame) {
  const extended = frame.extended ?? false;
  const id = frame.id;
  if (!Number.isInteger(id) || id < 0) {
    throw new WireFormatError(`CAN identifier must be a non-negative integer (got ${id})`, {
      field: 'id',
    });
  }
  if (extended ? id > 0x1fffffff : id > 0x7ff) {
    throw new WireFormatError(
      `${extended ? 29 : 11}-bit CAN identifier out of range: 0x${id.toString(16)}`,
      { field: 'id' },
    );
  }
  const fd = frame.fd ?? false;
  const rtr = frame.rtr ?? false;
  if (fd && rtr) {
    throw new WireUnsupportedError('CAN FD does not carry remote frames');
  }
  const data = toBytes(frame.data ?? []);
  if (rtr && data.length !== 0) {
    throw new WireFormatError('a CAN remote frame has no data field', { field: 'data' });
  }
  return {
    id,
    extended,
    rtr,
    fd,
    brs: frame.brs ?? false,
    esi: frame.esi ?? false,
    dlc: frame.dlc,
    data,
  };
}

/**
 * Encode a CAN frame as a bit array (SOF through intermission).
 *
 * @param {{
 *   id: number, extended?: boolean, rtr?: boolean, fd?: boolean, brs?: boolean,
 *   esi?: boolean, dlc?: number, data?: Uint8Array|ArrayBuffer|ArrayBufferView|number[],
 * }} frame
 * @returns {{
 *   bits: Uint8Array, rawBits: Uint8Array, crc: number, crcWidth: number,
 *   dlc: number, dataLength: number, stuffed: number, stuffCount: number,
 * }}
 */
export function encodeCanFrameBits(frame) {
  const value = normaliseFrame(frame);
  const dataLength = value.rtr
    ? (value.dlc === undefined ? 0 : canDlcToLength(value.dlc, value.fd))
    : value.data.length;
  const dlc = value.dlc ?? canLengthToDlc(dataLength, value.fd);
  if (value.fd) {
    const decoded = canDlcToLength(dlc, true);
    if (!value.rtr && decoded !== dataLength) {
      throw new WireFormatError(
        `CAN FD DLC ${dlc} carries ${decoded} bytes but ${dataLength} were supplied`,
        { field: 'dlc' },
      );
    }
  }

  const header = [];
  header.push(0); // SOF
  if (value.extended) {
    pushMsb((value.id >>> 18) & 0x7ff, 11, header);
    header.push(1); // SRR
    header.push(1); // IDE
    pushMsb(value.id & 0x3ffff, 18, header);
    header.push(value.rtr ? 1 : 0); // RTR / RRS
  } else {
    pushMsb(value.id, 11, header);
    header.push(value.rtr ? 1 : 0); // RTR
    header.push(0); // IDE
  }
  if (value.fd) {
    header.push(1); // FDF
    header.push(0); // res
    header.push(value.brs ? 1 : 0);
    header.push(value.esi ? 1 : 0);
  } else if (value.extended) {
    header.push(0); // r1
    header.push(0); // r0
  } else {
    header.push(0); // r0
  }
  pushMsb(dlc, 4, header);

  const payload = header.slice();
  if (!value.rtr) {
    for (const byte of value.data) pushMsb(byte, 8, payload);
  }

  let crcWidth;
  let crc;
  let dynamic;
  let stuffed;
  let stuffCount = 0;
  let frameBits;
  if (value.fd) {
    const long = dataLength > 16;
    dynamic = stuffCanBits(payload);
    stuffed = dynamic.bits;
    stuffCount = dynamic.stuffed;
    ({ width: crcWidth, value: crc } = canFdCrc(dynamic.bits, long));
    const crcBits = [];
    for (let bit = crcWidth - 1; bit >= 0; bit--) crcBits.push((crc >> bit) & 1);
    frameBits = stuffed.slice();
    const fsb = () => {
      const previous = frameBits[frameBits.length - 1] ?? 1;
      frameBits.push(previous ^ 1);
    };
    fsb();
    const gray = ((stuffCount & 0x07) ^ ((stuffCount & 0x07) >> 1)) & 0x07;
    let parity = 0;
    for (let bit = 2; bit >= 0; bit--) {
      const b = (gray >> bit) & 1;
      parity ^= b;
      frameBits.push(b);
    }
    frameBits.push(parity);
    fsb();
    for (let index = 0; index < crcBits.length; index += 4) {
      const end = Math.min(index + 4, crcBits.length);
      for (let inner = index; inner < end; inner++) frameBits.push(crcBits[inner]);
      // A fixed stuff bit follows each complete four-bit CRC group; a final
      // partial group is not followed by one.
      if (end - index === 4) fsb();
    }
  } else {
    crcWidth = 15;
    crc = canCrc15(payload);
    const crcBits = [];
    for (let bit = 14; bit >= 0; bit--) crcBits.push((crc >> bit) & 1);
    const stuffedResult = stuffCanBits([...payload, ...crcBits]);
    stuffed = stuffedResult.bits;
    stuffCount = stuffedResult.stuffed;
    frameBits = stuffedResult.bits.slice();
  }

  // CRC delimiter, ACK slot, ACK delimiter, EOF (7), intermission (3).
  frameBits.push(1, 1, 1);
  for (let i = 0; i < 7; i++) frameBits.push(1);
  for (let i = 0; i < 3; i++) frameBits.push(1);

  return {
    bits: Uint8Array.from(frameBits),
    rawBits: Uint8Array.from(stuffed ?? frameBits),
    crc,
    crcWidth,
    dlc,
    dataLength,
    stuffed: stuffCount,
    stuffCount,
  };
}

/** Pack a bit array (MSB first) into bytes, padding the final byte with zeros. */
export function canBitsToBytes(bits) {
  const input = toBytes(bits);
  const out = new Uint8Array(Math.ceil(input.length / 8));
  for (let i = 0; i < input.length; i++) {
    if (input[i]) out[i >> 3] |= 1 << (7 - (i & 7));
  }
  return out;
}

/** Unpack bytes into a bit array (MSB first). */
export function canBytesToBits(bytes) {
  const input = toBytes(bytes);
  const out = new Uint8Array(input.length * 8);
  for (let i = 0; i < input.length; i++) {
    for (let bit = 0; bit < 8; bit++) out[i * 8 + bit] = (input[i] >> (7 - bit)) & 1;
  }
  return out;
}

/** Convenience: encode to a padded byte array. */
export function encodeCanFrame(frame) {
  return canBitsToBytes(encodeCanFrameBits(frame).bits);
}

/**
 * Decode a CAN frame from a bit array.
 *
 * @param {Uint8Array|number[]} input
 * @param {{expectAck?: boolean}} [opts]
 * @returns {{
 *   id: number, extended: boolean, rtr: boolean, fd: boolean, brs: boolean,
 *   esi: boolean, dlc: number, length: number, data: Uint8Array,
 *   crc: number, crcWidth: number, bitsUsed: number, stuffCount: number,
 *   ack: number, error: null|string,
 * }}
 */
class CanBitReader {
  /** @param {Uint8Array|number[]} bits */
  constructor(bits) {
    this.bits = bits;
    this.index = 0;
    this.run = 0;
    this.last = -1;
    this.raw = [];
    this.logical = [];
  }

  readRaw() {
    if (this.index >= this.bits.length) {
      throw new WireFormatError('truncated CAN frame', { offset: this.index });
    }
    const bit = this.bits[this.index++] & 1;
    this.raw.push(bit);
    return bit;
  }

  consumeStuffBit() {
    const stuff = this.readRaw();
    if (stuff === this.last) {
      throw new WireFormatError('CAN stuff bit repeats the previous bit', {
        offset: this.index - 1,
        field: 'stuff-bit',
      });
    }
    this.last = stuff;
    this.run = 1;
    return stuff;
  }

  readLogical() {
    if (this.run === 5) this.consumeStuffBit();
    const bit = this.readRaw();
    this.logical.push(bit);
    if (bit === this.last) this.run++;
    else {
      this.last = bit;
      this.run = 1;
    }
    return bit;
  }

  readField(count) {
    const out = [];
    for (let i = 0; i < count; i++) out.push(this.readLogical());
    return out;
  }

  /** Consume a trailing stuff bit when a dynamically stuffed field ends. */
  endDynamicStuffing() {
    if (this.run === 5) this.consumeStuffBit();
  }
}

/**
 * Decode a CAN frame from a bit array.
 *
 * @param {Uint8Array|number[]} input
 * @param {{expectAck?: boolean}} [opts]
 * @returns {{
 *   id: number, extended: boolean, rtr: boolean, fd: boolean, brs: boolean,
 *   esi: boolean, dlc: number, length: number, data: Uint8Array,
 *   crc: number, crcWidth: number, bitsUsed: number, stuffCount: number,
 *   ack: number, error: null|string,
 * }}
 */
export function decodeCanFrameBits(input, opts = {}) {
  const bits = input instanceof Uint8Array || Array.isArray(input)
    ? input
    : canBytesToBits(input);
  if (bits.length < 20) {
    throw new WireFormatError(`CAN frame is too short (${bits.length} bits)`, { offset: 0 });
  }
  if (bits[0] !== 0) {
    throw new WireFormatError('CAN frame does not start with a dominant SOF bit', { offset: 0 });
  }

  const reader = new CanBitReader(bits);
  const sof = reader.readLogical();
  if (sof !== 0) throw new WireFormatError('invalid CAN SOF', { offset: 0 });

  const idBase = readMsb(reader.readField(11), 0, 11);
  const rtrOrSrr = reader.readLogical();
  const ide = reader.readLogical();
  let id = idBase;
  let extended = false;
  let rtr = false;

  if (ide === 1) {
    extended = true;
    id = (idBase << 18) | readMsb(reader.readField(18), 0, 18);
    rtr = reader.readLogical() === 1;
    const fdf = reader.readLogical();
    if (fdf === 1) {
      if (reader.readLogical() !== 0) {
        throw new WireFormatError('CAN FD reserved bit is recessive', { field: 'reserved' });
      }
      const brs = reader.readLogical() === 1;
      const esi = reader.readLogical() === 1;
      const dlc = readMsb(reader.readField(4), 0, 4);
      return finishFdFrame({ id, extended, rtr, brs, esi, dlc, reader, opts });
    }
    // In a classical extended frame this bit is r1; a recessive value selects
    // the CAN FD format instead.
    if (reader.readLogical() !== 0) {
      throw new WireFormatError('classical CAN r1 bit is recessive', { field: 'reserved' });
    }
    const dlc = readMsb(reader.readField(4), 0, 4);
    return finishClassicalFrame({ id, extended, rtr, dlc, reader, opts });
  }

  rtr = rtrOrSrr === 1;
  // In a classical base frame this bit is r0; a recessive value selects CAN FD.
  const fdf = reader.readLogical();
  if (fdf === 1) {
    if (reader.readLogical() !== 0) {
      throw new WireFormatError('CAN FD reserved bit is recessive', { field: 'reserved' });
    }
    const brs = reader.readLogical() === 1;
    const esi = reader.readLogical() === 1;
    const dlc = readMsb(reader.readField(4), 0, 4);
    return finishFdFrame({ id, extended, rtr, brs, esi, dlc, reader, opts });
  }
  const dlc = readMsb(reader.readField(4), 0, 4);
  return finishClassicalFrame({ id, extended, rtr, dlc, reader, opts });
}

/** Read the common CRC delimiter / ACK / EOF tail. */
function readFrameTail(reader, opts) {
  const crcDelimiter = reader.readRaw();
  if (crcDelimiter !== 1) throw new WireFormatError('CAN CRC delimiter is not recessive');
  const ack = reader.readRaw();
  if (opts.expectAck && ack !== 0) {
    throw new WireProtocolError('CAN frame was not acknowledged');
  }
  const ackDelimiter = reader.readRaw();
  if (ackDelimiter !== 1) throw new WireFormatError('CAN ACK delimiter is not recessive');
  const eof = [];
  for (let i = 0; i < 7; i++) eof.push(reader.readRaw());
  if (eof.some((bit) => bit !== 1)) {
    throw new WireFormatError('CAN EOF is not all recessive');
  }
  // The intermission field is optional in captured bit arrays.
  for (let i = 0; i < 3 && reader.index < reader.bits.length; i++) {
    reader.readRaw();
  }
  return ack;
}

/** @param {any} state */
function finishClassicalFrame(state) {
  const reader = state.reader;
  const length = canDlcToLength(state.dlc, false);
  const dataBits = [];
  if (!state.rtr) {
    for (let i = 0; i < length * 8; i++) dataBits.push(reader.readLogical());
  }
  // CRC-15 covers SOF through the end of the data field with stuff bits removed.
  const covered = reader.logical.slice();
  const crcBits = [];
  for (let i = 0; i < 15; i++) crcBits.push(reader.readLogical());
  const crcReceived = readMsb(crcBits, 0, 15);
  const crcComputed = canCrc15(covered);
  if (crcComputed !== crcReceived) {
    throw new WireProtocolError(
      `CAN CRC-15 mismatch: computed 0x${crcComputed.toString(16)} but frame carries 0x${crcReceived.toString(16)}`,
      { expected: crcComputed, actual: crcReceived },
    );
  }
  reader.endDynamicStuffing();
  const stuffedRegion = reader.raw.slice();
  const ack = readFrameTail(reader, state.opts ?? {});

  const data = new Uint8Array(state.rtr ? 0 : length);
  if (!state.rtr) {
    for (let i = 0; i < length; i++) {
      let byte = 0;
      for (let bit = 0; bit < 8; bit++) byte = (byte << 1) | dataBits[i * 8 + bit];
      data[i] = byte;
    }
  }
  return {
    id: state.id,
    extended: state.extended,
    rtr: state.rtr,
    fd: false,
    brs: false,
    esi: false,
    dlc: state.dlc,
    length,
    data,
    crc: crcReceived,
    crcWidth: 15,
    bitsUsed: reader.index,
    stuffCount: countStuffBits(stuffedRegion),
    ack,
    error: null,
  };
}

/** @param {any} state */
function finishFdFrame(state) {
  const reader = state.reader;
  const length = canDlcToLength(state.dlc, true);
  const dataBits = [];
  for (let i = 0; i < length * 8; i++) dataBits.push(reader.readLogical());
  reader.endDynamicStuffing();
  // CAN FD includes the dynamic stuff bits in the CRC input.
  const rawHeaderData = reader.raw.slice();
  let lastBit = rawHeaderData[rawHeaderData.length - 1] ?? 1;
  const readFixedStuff = () => {
    const bit = reader.readRaw();
    if (bit === lastBit) {
      throw new WireFormatError('CAN FD fixed stuff bit is not inverted', {
        field: 'fixed-stuff',
      });
    }
    lastBit = bit;
    return bit;
  };

  // The CRC field starts with a fixed stuff bit, then the four-bit stuff count.
  readFixedStuff();
  const countBits = [];
  for (let i = 0; i < 4; i++) {
    lastBit = reader.readRaw();
    countBits.push(lastBit);
  }
  const gray = readMsb(countBits, 0, 3);
  const parity = countBits[3];
  let parityCheck = 0;
  for (let i = 0; i < 3; i++) parityCheck ^= countBits[i];
  if (parityCheck !== parity) {
    throw new WireFormatError('CAN FD stuff-count parity is wrong', { field: 'stuff-count' });
  }
  const countValue = grayToBinary(gray);

  const crcWidth = length <= 16 ? 17 : 21;
  const crcBits = [];
  for (let i = 0; i < crcWidth; i++) {
    // A fixed stuff bit precedes each group of four CRC bits. No stuff bit
    // follows a final partial group.
    if (i % 4 === 0) readFixedStuff();
    lastBit = reader.readRaw();
    crcBits.push(lastBit);
  }
  const crcReceived = readMsb(crcBits, 0, crcWidth);
  const crcComputed = canFdCrc(rawHeaderData, crcWidth === 21).value;
  if (crcComputed !== crcReceived) {
    throw new WireProtocolError(
      `CAN FD CRC-${crcWidth} mismatch: computed 0x${crcComputed.toString(16)} but frame carries 0x${crcReceived.toString(16)}`,
      { expected: crcComputed, actual: crcReceived },
    );
  }
  const actualStuffCount = countStuffBits(rawHeaderData);
  if ((actualStuffCount & 0x07) !== countValue) {
    throw new WireFormatError(
      `CAN FD stuff count ${countValue} does not match ${actualStuffCount & 0x07}`,
      { field: 'stuff-count' },
    );
  }
  const ack = readFrameTail(reader, state.opts ?? {});

  const data = new Uint8Array(state.rtr ? 0 : length);
  if (!state.rtr) {
    for (let i = 0; i < length; i++) {
      let byte = 0;
      for (let bit = 0; bit < 8; bit++) byte = (byte << 1) | dataBits[i * 8 + bit];
      data[i] = byte;
    }
  }
  return {
    id: state.id,
    extended: state.extended,
    rtr: state.rtr,
    fd: true,
    brs: state.brs,
    esi: state.esi,
    dlc: state.dlc,
    length,
    data,
    crc: crcReceived,
    crcWidth,
    bitsUsed: reader.index,
    stuffCount: actualStuffCount,
    ack,
    error: null,
  };
}

/**
 * Count the number of stuff bits in a stuffed sequence. Used for diagnostics.
 * @param {Uint8Array|number[]} bits
 */
function countStuffBits(bits) {
  let run = 0;
  let last = -1;
  let count = 0;
  for (const value of bits) {
    const bit = value & 1;
    if (bit === last) run++;
    else {
      last = bit;
      run = 1;
    }
    if (run === 5) {
      count++;
      // The following stuff bit is inverted, so reset the run.
      run = 1;
    }
  }
  return count;
}

/** Gray code to binary. @param {number} gray */
function grayToBinary(gray) {
  let binary = 0;
  for (let shift = 0; shift < 8; shift++) binary ^= gray >> shift;
  return binary & 0x07;
}

/**
 * Decode a CAN frame from bytes produced by `encodeCanFrame`.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} bytes
 * @param {object} [opts]
 */
export function decodeCanFrame(bytes, opts = {}) {
  return decodeCanFrameBits(canBytesToBits(bytes), opts);
}

/**
 * Non-destructive arbitration: dominant (0) wins, so the numerically lowest
 * identifier wins. Extended frames compare the base ID first.
 *
 * @param {Array<Record<string, any>>} frames
 * @returns {{winner: number, key: number[]}}
 */
export function arbitrateCanFrames(frames) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new TypeError('arbitrateCanFrames needs at least one frame');
  }
  const keys = frames.map((frame) => {
    const value = normaliseFrame(frame);
    const bits = [];
    if (value.extended) {
      pushMsb((value.id >>> 18) & 0x7ff, 11, bits);
      bits.push(1, 1);
      pushMsb(value.id & 0x3ffff, 18, bits);
      bits.push(value.rtr ? 1 : 0);
    } else {
      pushMsb(value.id, 11, bits);
      bits.push(value.rtr ? 1 : 0, 0);
    }
    return bits;
  });
  let alive = keys.map((_, index) => index);
  for (let bit = 0; ; bit++) {
    if (alive.length === 1) return { winner: alive[0], key: keys[alive[0]] };
    let zero = false;
    let one = false;
    for (const index of alive) {
      if ((keys[index][bit] ?? 1) === 0) zero = true;
      else one = true;
    }
    if (zero && one) {
      alive = alive.filter((index) => (keys[index][bit] ?? 1) === 0);
      continue;
    }
    if (alive.every((index) => bit >= keys[index].length)) {
      return { winner: alive[0], key: keys[alive[0]] };
    }
  }
}

/** Acceptance filter. */
export class CanFilter {
  /**
   * @param {{id: number, mask?: number, extended?: boolean, fd?: boolean,
   *   rtr?: boolean, minId?: number, maxId?: number}} opts
   */
  constructor(opts) {
    this.id = opts.id ?? 0;
    this.mask = opts.mask ?? (opts.id === undefined
      ? 0
      : (opts.extended ? 0x1fffffff : 0x7ff));
    this.extended = opts.extended;
    this.fd = opts.fd;
    this.rtr = opts.rtr;
    this.minId = opts.minId;
    this.maxId = opts.maxId;
  }

  /** @param {Record<string, any>} frame @returns {boolean} */
  matches(frame) {
    if (this.extended !== undefined && (frame.extended ?? false) !== this.extended) return false;
    if (this.fd !== undefined && (frame.fd ?? false) !== this.fd) return false;
    if (this.rtr !== undefined && (frame.rtr ?? false) !== this.rtr) return false;
    if (this.minId !== undefined && frame.id < this.minId) return false;
    if (this.maxId !== undefined && frame.id > this.maxId) return false;
    return (frame.id & this.mask) === (this.id & this.mask);
  }
}

/** A bank of acceptance filters; an empty bank accepts everything. */
export class CanFilterBank {
  constructor() {
    /** @type {CanFilter[]} */
    this.filters = [];
  }

  /** @param {CanFilter|Record<string, any>} filter */
  add(filter) {
    const entry = filter instanceof CanFilter ? filter : new CanFilter(filter);
    this.filters.push(entry);
    return entry;
  }

  /** @param {Record<string, any>} frame */
  matches(frame) {
    if (this.filters.length === 0) return true;
    return this.filters.some((filter) => filter.matches(frame));
  }
}

/** CAN bit timing from a clock and segment sizes. */
export class CanBitTiming {
  /**
   * @param {{clockHz: number, prescaler: number, tseg1: number, tseg2: number, sjw?: number}} opts
   */
  constructor(opts) {
    this.clockHz = opts.clockHz;
    this.prescaler = opts.prescaler ?? 1;
    this.tseg1 = opts.tseg1;
    this.tseg2 = opts.tseg2;
    this.sjw = opts.sjw ?? 1;
    for (const [name, value] of [
      ['clockHz', this.clockHz],
      ['prescaler', this.prescaler],
      ['tseg1', this.tseg1],
      ['tseg2', this.tseg2],
      ['sjw', this.sjw],
    ]) {
      if (!Number.isInteger(value) || value <= 0) {
        throw new RangeError(`CAN bit timing ${name} must be a positive integer (got ${value})`);
      }
    }
    this.tq = this.prescaler / this.clockHz;
    this.bitTime = 1 + this.tseg1 + this.tseg2;
    this.bitRate = this.clockHz / (this.prescaler * this.bitTime);
    this.samplePoint = (1 + this.tseg1) / this.bitTime;
  }

  /**
   * Derive a timing configuration close to the requested bit rate.
   * @param {number} clockHz
   * @param {number} bitRate
   * @param {{samplePoint?: number, sjw?: number}} [opts]
   */
  static fromBitRate(clockHz, bitRate, opts = {}) {
    if (!Number.isFinite(clockHz) || clockHz <= 0) throw new RangeError('CAN clock must be positive');
    if (!Number.isFinite(bitRate) || bitRate <= 0) throw new RangeError('CAN bit rate must be positive');
    const target = opts.samplePoint ?? 0.875;
    let best = null;
    for (let prescaler = 1; prescaler <= 1024; prescaler++) {
      const bitTime = clockHz / (prescaler * bitRate);
      if (!Number.isFinite(bitTime)) break;
      const rounded = Math.round(bitTime);
      if (rounded < 4 || rounded > 385 || Math.abs(bitTime - rounded) > 0.05) continue;
      const tseg1 = Math.max(1, Math.round((rounded - 1) * target));
      const tseg2 = rounded - 1 - tseg1;
      if (tseg2 < 1) continue;
      const error = Math.abs((1 + tseg1 + tseg2) - bitTime);
      if (best === null || error < best.error) {
        best = { clockHz, prescaler, tseg1, tseg2, sjw: opts.sjw ?? 1, error };
      }
    }
    if (best === null) {
      throw new RangeError(
        `no CAN timing for ${bitRate} bit/s at ${clockHz} Hz`,
      );
    }
    return new CanBitTiming(best);
  }
}

/** Error-active/passive/bus-off controller model with queues. */
export class CanController {
  /** @param {{filters?: CanFilterBank, loopback?: boolean}} [opts] */
  constructor(opts = {}) {
    this.filters = opts.filters ?? new CanFilterBank();
    this.loopback = opts.loopback ?? false;
    this.rxQueue = [];
    this.txQueue = [];
    this.tec = 0;
    this.rec = 0;
    this.state = 'error-active';
    this.lastError = null;
  }

  get errorActive() {
    return this.state === 'error-active';
  }

  get busOff() {
    return this.state === 'bus-off';
  }

  /** @param {Record<string, any>} frame */
  transmit(frame) {
    if (this.busOff) throw new WireProtocolError('CAN controller is bus-off');
    this.txQueue.push(frame);
    if (this.loopback) this.receive(frame);
    return frame;
  }

  /** @param {Record<string, any>} frame @returns {boolean} */
  receive(frame) {
    if (!this.filters.matches(frame)) return false;
    this.rxQueue.push(frame);
    return true;
  }

  /** @returns {Record<string, any>|undefined} */
  nextReceived() {
    return this.rxQueue.shift();
  }

  /** @returns {Record<string, any>|undefined} */
  nextTransmit() {
    return this.txQueue.shift();
  }

  /** @param {boolean} [transmitError] */
  recordError(transmitError = true) {
    if (transmitError) this.tec = Math.min(256, this.tec + 8);
    else this.rec = Math.min(256, this.rec + 8);
    this.updateState();
  }

  /** @param {boolean} [success] */
  recordSuccess(success = true) {
    if (success && this.tec > 0) this.tec--;
    this.updateState();
    return this.state;
  }

  updateState() {
    if (this.tec >= 256) this.state = 'bus-off';
    else if (this.tec >= 128 || this.rec >= 128) this.state = 'error-passive';
    else this.state = 'error-active';
    return this.state;
  }

  /** Recover from bus-off after 128 recessive bits. */
  recover() {
    if (this.state !== 'bus-off') return this.state;
    this.tec = 0;
    this.rec = 0;
    this.state = 'error-active';
    return this.state;
  }
}

const ISO_TP_FLOW_STATUS = Object.freeze({
  CONTINUE: 0,
  WAIT: 1,
  OVERFLOW: 2,
});

export const ISO_TP = Object.freeze({
  SINGLE_FRAME: 0,
  FIRST_FRAME: 1,
  CONSECUTIVE_FRAME: 2,
  FLOW_CONTROL: 3,
});

/**
 * Encode an ISO-TP payload into CAN data frames.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} payload
 * @param {{canFd?: boolean, padding?: number, blockSize?: number, stMin?: number,
 *   maxFrameBytes?: number}} [opts]
 * @returns {Uint8Array[]}
 */
export function encodeIsoTp(payload, opts = {}) {
  const data = toBytes(payload);
  const canFd = opts.canFd ?? false;
  const maxBytes = opts.maxFrameBytes ?? (canFd ? CAN_FD_MAX_DATA : CAN_MAX_DATA);
  if (!Number.isInteger(maxBytes) || maxBytes < 8 || maxBytes > CAN_FD_MAX_DATA) {
    throw new RangeError(`ISO-TP frame size must be 8..64 (got ${maxBytes})`);
  }
  const padding = opts.padding ?? 0;
  if (!Number.isInteger(padding) || padding < 0 || padding > 0xff) {
    throw new RangeError(`ISO-TP padding must be a byte (got ${padding})`);
  }
  const pad = (frame) => {
    if (frame.length >= maxBytes) return frame;
    const out = new Uint8Array(maxBytes).fill(padding);
    out.set(frame);
    return out;
  };

  const normalSingleMax = Math.min(0x0f, maxBytes - 1);
  if (data.length > 0 && data.length <= normalSingleMax) {
    const frame = new Uint8Array(1 + data.length);
    frame[0] = (ISO_TP.SINGLE_FRAME << 4) | data.length;
    frame.set(data, 1);
    return [pad(frame)];
  }
  // An escaped single frame carries an explicit length byte, so it needs two
  // bytes of overhead. Longer payloads must be segmented.
  if (data.length <= maxBytes - 2) {
    const frame = new Uint8Array(2 + data.length);
    frame[0] = ISO_TP.SINGLE_FRAME << 4;
    frame[1] = data.length;
    frame.set(data, 2);
    return [pad(frame)];
  }

  const frames = [];
  let firstLength;
  if (data.length <= 0xfff) {
    firstLength = 2;
    const first = new Uint8Array(maxBytes);
    first[0] = (ISO_TP.FIRST_FRAME << 4) | ((data.length >> 8) & 0x0f);
    first[1] = data.length & 0xff;
    first.set(data.subarray(0, maxBytes - firstLength), firstLength);
    frames.push(pad(first));
  } else {
    firstLength = 6;
    const first = new Uint8Array(maxBytes);
    first[0] = ISO_TP.FIRST_FRAME << 4;
    first[1] = 0;
    first[2] = (data.length >>> 24) & 0xff;
    first[3] = (data.length >>> 16) & 0xff;
    first[4] = (data.length >>> 8) & 0xff;
    first[5] = data.length & 0xff;
    first.set(data.subarray(0, maxBytes - firstLength), firstLength);
    frames.push(pad(first));
  }
  let offset = maxBytes - firstLength;
  let sequence = 1;
  while (offset < data.length) {
    const chunk = data.subarray(offset, offset + maxBytes - 1);
    const frame = new Uint8Array(maxBytes).fill(padding);
    frame[0] = (ISO_TP.CONSECUTIVE_FRAME << 4) | (sequence & 0x0f);
    frame.set(chunk, 1);
    frames.push(frame);
    offset += chunk.length;
    sequence = (sequence + 1) & 0x0f;
  }
  return frames;
}

/**
 * Encode an ISO-TP flow-control frame.
 * @param {0|1|2} status
 * @param {{blockSize?: number, stMin?: number, maxFrameBytes?: number, padding?: number}} [opts]
 */
export function encodeIsoTpFlowControl(status, opts = {}) {
  if (![0, 1, 2].includes(status)) {
    throw new RangeError(`ISO-TP flow status must be 0, 1 or 2 (got ${status})`);
  }
  const maxBytes = opts.maxFrameBytes ?? CAN_MAX_DATA;
  const frame = new Uint8Array(maxBytes).fill(opts.padding ?? 0);
  frame[0] = (ISO_TP.FLOW_CONTROL << 4) | status;
  frame[1] = opts.blockSize ?? 0;
  frame[2] = opts.stMin ?? 0;
  return frame;
}

/**
 * Decode one ISO-TP frame.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {{type: string, length?: number, data?: Uint8Array, sequence?: number,
 *   status?: number, blockSize?: number, stMin?: number, extendedLength?: boolean}}
 */
export function decodeIsoTpFrame(input) {
  const bytes = toBytes(input);
  if (bytes.length === 0) throw new WireFormatError('ISO-TP frame is empty');
  const type = bytes[0] >> 4;
  const low = bytes[0] & 0x0f;
  switch (type) {
    case ISO_TP.SINGLE_FRAME: {
      let length;
      let offset;
      if (low !== 0) {
        length = low;
        offset = 1;
      } else if (bytes.length >= 2) {
        // CAN FD escaped single frame: the second byte carries SF_DL.
        length = bytes[1];
        offset = 2;
      } else {
        // A bare zero-length single frame is valid on classical CAN.
        length = 0;
        offset = 1;
      }
      if (length > bytes.length - offset) {
        throw new WireFormatError(
          `ISO-TP single frame declares ${length} bytes but carries ${bytes.length - offset}`,
        );
      }
      return { type: 'single', length, data: bytes.slice(offset, offset + length) };
    }
    case ISO_TP.FIRST_FRAME: {
      if (bytes.length < 2) throw new WireFormatError('ISO-TP first frame is truncated');
      let length;
      let offset;
      let extendedLength = false;
      const shortLength = (low << 8) | bytes[1];
      if (shortLength === 0) {
        // FF_DL == 0 selects the 32-bit length form; a short value of zero is
        // otherwise the only way to signal the escape.
        if (bytes.length < 6) throw new WireFormatError('ISO-TP extended first frame is truncated');
        length = ((bytes[2] << 24) | (bytes[3] << 16) | (bytes[4] << 8) | bytes[5]) >>> 0;
        offset = 6;
        extendedLength = true;
      } else {
        length = shortLength;
        offset = 2;
      }
      if (length <= 7) {
        throw new WireFormatError(`ISO-TP first frame length ${length} belongs in a single frame`);
      }
      return { type: 'first', length, data: bytes.slice(offset), extendedLength };
    }
    case ISO_TP.CONSECUTIVE_FRAME:
      return { type: 'consecutive', sequence: low, data: bytes.slice(1) };
    case ISO_TP.FLOW_CONTROL: {
      if (low > 2) {
        throw new WireFormatError(`ISO-TP flow status ${low} is reserved`);
      }
      if (bytes.length < 3) throw new WireFormatError('ISO-TP flow-control frame is truncated');
      return {
        type: 'flow-control',
        status: low,
        blockSize: bytes[1],
        stMin: bytes[2],
      };
    }
    default:
      throw new WireFormatError(`unknown ISO-TP frame type ${type}`);
  }
}

/**
 * Streaming ISO-TP reassembler.
 *
 * `push(frame)` returns one of:
 *   - `{type: 'complete', payload}`
 *   - `{type: 'first', length, flowControl}` where the caller should transmit
 *     `flowControl` and then keep pushing consecutive frames;
 *   - `{type: 'consecutive', sequence}`;
 *   - `{type: 'flow-control', ...}`.
 */
export class IsoTpReassembler {
  /** @param {{maxLength?: number, blockSize?: number, stMin?: number}} [opts] */
  constructor(opts = {}) {
    this.maxLength = opts.maxLength ?? 0xffffffff;
    this.blockSize = opts.blockSize ?? 0;
    this.stMin = opts.stMin ?? 0;
    this.reset();
  }

  reset() {
    this.length = 0;
    this.buffer = new Uint8Array(0);
    this.expectedSequence = 1;
    this.active = false;
    this.receivedSinceFlowControl = 0;
    this.lastStatus = null;
  }

  /** @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input */
  push(input) {
    const frame = decodeIsoTpFrame(input);
    if (frame.type === 'flow-control') {
      this.lastStatus = frame;
      return frame;
    }
    if (frame.type === 'single') {
      return { type: 'complete', payload: frame.data };
    }
    if (frame.type === 'first') {
      if (frame.length > this.maxLength) {
        this.reset();
        return {
          type: 'overflow',
          length: frame.length,
          flowControl: encodeIsoTpFlowControl(ISO_TP_FLOW_STATUS.OVERFLOW),
        };
      }
      this.active = true;
      this.length = frame.length;
      this.buffer = frame.data.slice(0, frame.length);
      this.expectedSequence = 1;
      this.receivedSinceFlowControl = 0;
      return {
        type: 'first',
        length: frame.length,
        flowControl: encodeIsoTpFlowControl(ISO_TP_FLOW_STATUS.CONTINUE, {
          blockSize: this.blockSize,
          stMin: this.stMin,
        }),
      };
    }
    if (!this.active) {
      throw new WireProtocolError('ISO-TP consecutive frame without a first frame');
    }
    if (frame.sequence !== this.expectedSequence) {
      this.reset();
      throw new WireProtocolError(
        `ISO-TP sequence ${frame.sequence} received, expected ${this.expectedSequence}`,
        { expected: this.expectedSequence, actual: frame.sequence },
      );
    }
    const remaining = this.length - this.buffer.length;
    const chunk = frame.data.slice(0, Math.max(0, remaining));
    this.buffer = concatBytes(this.buffer, chunk);
    this.expectedSequence = (this.expectedSequence + 1) & 0x0f;
    this.receivedSinceFlowControl++;
    if (this.buffer.length >= this.length) {
      const payload = this.buffer.slice(0, this.length);
      this.reset();
      return { type: 'complete', payload };
    }
    if (this.blockSize > 0 && this.receivedSinceFlowControl >= this.blockSize) {
      this.receivedSinceFlowControl = 0;
      return {
        type: 'consecutive',
        sequence: frame.sequence,
        flowControl: encodeIsoTpFlowControl(ISO_TP_FLOW_STATUS.CONTINUE, {
          blockSize: this.blockSize,
          stMin: this.stMin,
        }),
      };
    }
    return { type: 'consecutive', sequence: frame.sequence };
  }
}

/** Decode an ISO-TP payload in one call. @param {Array<Uint8Array|number[]>} frames */
export function decodeIsoTp(frames) {
  const reassembler = new IsoTpReassembler();
  let result = null;
  for (const frame of frames) {
    result = reassembler.push(frame);
    if (result.type === 'complete') return result.payload;
  }
  if (result === null) throw new WireFormatError('ISO-TP needs at least one frame');
  if (result.type === 'overflow') {
    throw new WireProtocolError(
      `ISO-TP payload of ${result.length} bytes exceeds the reassembler limit`,
      { length: result.length },
    );
  }
  throw new WireFormatError('ISO-TP payload is incomplete');
}

export const UDS_SERVICE = Object.freeze({
  DIAGNOSTIC_SESSION_CONTROL: 0x10,
  ECU_RESET: 0x11,
  CLEAR_DIAGNOSTIC_INFORMATION: 0x14,
  READ_DTC_INFORMATION: 0x19,
  READ_DATA_BY_IDENTIFIER: 0x22,
  READ_MEMORY_BY_ADDRESS: 0x23,
  READ_SCALING_DATA_BY_IDENTIFIER: 0x24,
  SECURITY_ACCESS: 0x27,
  COMMUNICATION_CONTROL: 0x28,
  WRITE_DATA_BY_IDENTIFIER: 0x2e,
  INPUT_OUTPUT_CONTROL_BY_IDENTIFIER: 0x2f,
  ROUTINE_CONTROL: 0x31,
  REQUEST_DOWNLOAD: 0x34,
  REQUEST_UPLOAD: 0x35,
  TRANSFER_DATA: 0x36,
  REQUEST_TRANSFER_EXIT: 0x37,
  TESTER_PRESENT: 0x3e,
  CONTROL_DTC_SETTING: 0x85,
  RESPONSE_ON_EVENT: 0x86,
  LINK_CONTROL: 0x87,
});

export const UDS_NRC = Object.freeze({
  GENERAL_REJECT: 0x10,
  SERVICE_NOT_SUPPORTED: 0x11,
  SUB_FUNCTION_NOT_SUPPORTED: 0x12,
  INCORRECT_MESSAGE_LENGTH_OR_INVALID_FORMAT: 0x13,
  RESPONSE_TOO_LONG: 0x14,
  BUSY_REPEAT_REQUEST: 0x21,
  CONDITIONS_NOT_CORRECT: 0x22,
  REQUEST_SEQUENCE_ERROR: 0x24,
  NO_RESPONSE_FROM_SUBNET_COMPONENT: 0x25,
  FAILURE_PREVENTS_EXECUTION_OF_REQUESTED_ACTION: 0x26,
  REQUEST_OUT_OF_RANGE: 0x31,
  SECURITY_ACCESS_DENIED: 0x33,
  AUTHENTICATION_REQUIRED: 0x34,
  INVALID_KEY: 0x35,
  EXCEEDED_NUMBER_OF_ATTEMPTS: 0x36,
  REQUIRED_TIME_DELAY_NOT_EXPIRED: 0x37,
  UPLOAD_DOWNLOAD_NOT_ACCEPTED: 0x70,
  TRANSFER_DATA_SUSPENDED: 0x71,
  GENERAL_PROGRAMMING_FAILURE: 0x72,
  WRONG_BLOCK_SEQUENCE_COUNTER: 0x73,
  REQUEST_CORRECTLY_RECEIVED_RESPONSE_PENDING: 0x78,
  SUB_FUNCTION_NOT_SUPPORTED_IN_ACTIVE_SESSION: 0x7e,
  SERVICE_NOT_SUPPORTED_IN_ACTIVE_SESSION: 0x7f,
});

export const UDS_SESSION = Object.freeze({
  DEFAULT: 0x01,
  PROGRAMMING: 0x02,
  EXTENDED: 0x03,
  SAFETY_SYSTEM: 0x04,
});

/**
 * Encode a UDS request.
 *
 * @param {number} service
 * @param {{subfunction?: number, data?: Uint8Array|ArrayBuffer|ArrayBufferView|number[],
 *   suppressPositiveResponse?: boolean}} [opts]
 * @returns {Uint8Array}
 */
export function encodeUdsRequest(service, opts = {}) {
  if (!Number.isInteger(service) || service < 0 || service > 0xbf) {
    throw new WireFormatError(`UDS service must be 0x00..0xBF (got ${service})`, {
      field: 'service',
    });
  }
  const parts = [Uint8Array.of(service)];
  if (opts.subfunction !== undefined) {
    if (!Number.isInteger(opts.subfunction) || opts.subfunction < 0 || opts.subfunction > 0x7f) {
      throw new WireFormatError(`UDS sub-function must be 0x00..0x7F (got ${opts.subfunction})`);
    }
    const flag = opts.suppressPositiveResponse ? 0x80 : 0;
    parts.push(Uint8Array.of(opts.subfunction | flag));
  } else if (opts.suppressPositiveResponse) {
    throw new WireFormatError('suppressPositiveResponse needs a sub-function');
  }
  if (opts.data !== undefined) parts.push(toBytes(opts.data));
  return concatBytes(...parts);
}

/**
 * Decode a UDS request.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {{service: number, subfunction: number|null, suppressPositiveResponse: boolean,
 *   data: Uint8Array, serviceName: string}}
 */
export function decodeUdsRequest(input) {
  const bytes = toBytes(input);
  if (bytes.length === 0) throw new WireFormatError('UDS request is empty');
  const service = bytes[0];
  if (service >= 0x40) {
    throw new WireFormatError(`UDS request service 0x${service.toString(16)} has the response bit`);
  }
  let subfunction = null;
  let suppress = false;
  let offset = 1;
  if (service === UDS_SERVICE.DIAGNOSTIC_SESSION_CONTROL ||
      service === UDS_SERVICE.ECU_RESET ||
      service === UDS_SERVICE.SECURITY_ACCESS ||
      service === UDS_SERVICE.COMMUNICATION_CONTROL ||
      service === UDS_SERVICE.ROUTINE_CONTROL ||
      service === UDS_SERVICE.TESTER_PRESENT ||
      service === UDS_SERVICE.CONTROL_DTC_SETTING ||
      service === UDS_SERVICE.READ_DTC_INFORMATION ||
      service === UDS_SERVICE.INPUT_OUTPUT_CONTROL_BY_IDENTIFIER) {
    if (bytes.length < 2) {
      throw new WireFormatError(`UDS service 0x${service.toString(16)} needs a sub-function`);
    }
    subfunction = bytes[1] & 0x7f;
    suppress = (bytes[1] & 0x80) !== 0;
    offset = 2;
  }
  return {
    service,
    subfunction,
    suppressPositiveResponse: suppress,
    data: bytes.slice(offset),
    serviceName: UDS_SERVICE_NAMES[service] ?? `0x${service.toString(16)}`,
  };
}

const UDS_SERVICE_NAMES = Object.freeze({
  0x10: 'DiagnosticSessionControl',
  0x11: 'ECUReset',
  0x14: 'ClearDiagnosticInformation',
  0x19: 'ReadDTCInformation',
  0x22: 'ReadDataByIdentifier',
  0x23: 'ReadMemoryByAddress',
  0x24: 'ReadScalingDataByIdentifier',
  0x27: 'SecurityAccess',
  0x28: 'CommunicationControl',
  0x2e: 'WriteDataByIdentifier',
  0x2f: 'InputOutputControlByIdentifier',
  0x31: 'RoutineControl',
  0x34: 'RequestDownload',
  0x35: 'RequestUpload',
  0x36: 'TransferData',
  0x37: 'RequestTransferExit',
  0x3e: 'TesterPresent',
  0x85: 'ControlDTCSetting',
  0x86: 'ResponseOnEvent',
  0x87: 'LinkControl',
});

export { UDS_SERVICE_NAMES };

/**
 * Encode a UDS positive response.
 * @param {number} requestService
 * @param {{subfunction?: number, data?: Uint8Array|ArrayBuffer|ArrayBufferView|number[]}} [opts]
 */
export function encodeUdsPositiveResponse(requestService, opts = {}) {
  if (!Number.isInteger(requestService) || requestService < 0 || requestService > 0xbf) {
    throw new WireFormatError(`UDS service must be 0x00..0xBF (got ${requestService})`);
  }
  const parts = [Uint8Array.of((requestService + 0x40) & 0xff)];
  if (opts.subfunction !== undefined) {
    parts.push(Uint8Array.of(opts.subfunction & 0x7f));
  }
  if (opts.data !== undefined) parts.push(toBytes(opts.data));
  return concatBytes(...parts);
}

/**
 * Encode a UDS negative response.
 * @param {number} requestService
 * @param {number} nrc
 */
export function encodeUdsNegativeResponse(requestService, nrc) {
  if (!Number.isInteger(nrc) || nrc < 0 || nrc > 0xff) {
    throw new WireFormatError(`UDS NRC must be 0x00..0xFF (got ${nrc})`);
  }
  return Uint8Array.of(0x7f, requestService & 0xff, nrc);
}

/**
 * Decode a UDS response (positive or negative).
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 */
export function decodeUdsResponse(input) {
  const bytes = toBytes(input);
  if (bytes.length === 0) throw new WireFormatError('UDS response is empty');
  if (bytes[0] === 0x7f) {
    if (bytes.length < 3) throw new WireFormatError('UDS negative response is truncated');
    const nrc = bytes[2];
    return {
      positive: false,
      requestService: bytes[1],
      nrc,
      nrcName: UDS_NRC_NAMES[nrc] ?? `0x${nrc.toString(16)}`,
      data: bytes.slice(3),
    };
  }
  const requestService = (bytes[0] - 0x40) & 0xff;
  let subfunction = null;
  let offset = 1;
  if (UDS_SERVICE_SUBFUNCTION.has(requestService)) {
    if (bytes.length < 2) throw new WireFormatError('UDS positive response lacks a sub-function');
    subfunction = bytes[1] & 0x7f;
    offset = 2;
  }
  return {
    positive: true,
    requestService,
    service: bytes[0],
    subfunction,
    data: bytes.slice(offset),
  };
}

const UDS_SERVICE_SUBFUNCTION = new Set([
  UDS_SERVICE.DIAGNOSTIC_SESSION_CONTROL,
  UDS_SERVICE.ECU_RESET,
  UDS_SERVICE.SECURITY_ACCESS,
  UDS_SERVICE.COMMUNICATION_CONTROL,
  UDS_SERVICE.ROUTINE_CONTROL,
  UDS_SERVICE.TESTER_PRESENT,
  UDS_SERVICE.CONTROL_DTC_SETTING,
  UDS_SERVICE.READ_DTC_INFORMATION,
  UDS_SERVICE.INPUT_OUTPUT_CONTROL_BY_IDENTIFIER,
]);

const UDS_NRC_NAMES = Object.freeze({
  0x10: 'generalReject',
  0x11: 'serviceNotSupported',
  0x12: 'subFunctionNotSupported',
  0x13: 'incorrectMessageLengthOrInvalidFormat',
  0x14: 'responseTooLong',
  0x21: 'busyRepeatRequest',
  0x22: 'conditionsNotCorrect',
  0x24: 'requestSequenceError',
  0x25: 'noResponseFromSubnetComponent',
  0x26: 'failurePreventsExecutionOfRequestedAction',
  0x31: 'requestOutOfRange',
  0x33: 'securityAccessDenied',
  0x34: 'authenticationRequired',
  0x35: 'invalidKey',
  0x36: 'exceededNumberOfAttempts',
  0x37: 'requiredTimeDelayNotExpired',
  0x70: 'uploadDownloadNotAccepted',
  0x71: 'transferDataSuspended',
  0x72: 'generalProgrammingFailure',
  0x73: 'wrongBlockSequenceCounter',
  0x78: 'requestCorrectlyReceivedResponsePending',
  0x7e: 'subFunctionNotSupportedInActiveSession',
  0x7f: 'serviceNotSupportedInActiveSession',
});

export { UDS_NRC_NAMES };

/** UDS diagnostic session state. */
export class UdsSession {
  constructor() {
    this.session = UDS_SESSION.DEFAULT;
    this.securityLevel = 0;
    this.pending = false;
    this.lastRequest = null;
  }

  /** @param {number} session */
  setSession(session) {
    if (!Object.values(UDS_SESSION).includes(session)) {
      throw new WireFormatError(`unknown UDS session 0x${session.toString(16)}`);
    }
    this.session = session;
    return this;
  }

  /** @param {number} level */
  unlock(level) {
    if (!Number.isInteger(level) || level < 0) {
      throw new RangeError(`UDS security level must be a non-negative integer (got ${level})`);
    }
    this.securityLevel = level;
    return this;
  }

  /** @param {Uint8Array|number[]} request */
  record(request) {
    this.lastRequest = decodeUdsRequest(request);
    return this.lastRequest;
  }
}

const DTC_LETTERS = Object.freeze(['P', 'C', 'B', 'U']);

/**
 * Encode a diagnostic trouble code: three code bytes plus the status byte.
 *
 * `code` is a string such as `P0301` or an object
 * `{letter: 'P', firstDigit: 0, digits: '301'}`.
 *
 * @param {string|{letter: string, firstDigit?: number, digits: string}} code
 * @param {number} [status]
 * @returns {Uint8Array}
 */
export function encodeDtc(code, status = 0) {
  let letter;
  let firstDigit;
  let digits;
  if (typeof code === 'string') {
    const match = /^([PCBU])([0-3])([0-9A-Fa-f]{3})$/.exec(code.trim().toUpperCase());
    if (!match) throw new WireFormatError(`invalid DTC ${JSON.stringify(code)}`);
    letter = match[1];
    firstDigit = Number(match[2]);
    digits = match[3];
  } else {
    letter = code.letter.toUpperCase();
    firstDigit = code.firstDigit ?? 0;
    digits = code.digits;
    if (!/^[0-9A-Fa-f]{3}$/.test(digits)) throw new WireFormatError(`invalid DTC digits ${digits}`);
  }
  const letterIndex = DTC_LETTERS.indexOf(letter);
  if (letterIndex < 0) throw new WireFormatError(`invalid DTC letter ${letter}`);
  const n1 = Number.parseInt(digits[0], 16);
  const n2 = Number.parseInt(digits[1], 16);
  const n3 = Number.parseInt(digits[2], 16);
  return Uint8Array.of(
    (letterIndex << 6) | ((firstDigit & 0x03) << 4) | n1,
    (n2 << 4) | n3,
    status & 0xff,
  );
}

/**
 * Decode a three-byte DTC plus status.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 */
export function decodeDtc(input) {
  const bytes = toBytes(input);
  if (bytes.length !== 3) throw new WireFormatError('a DTC is exactly three bytes');
  const letter = DTC_LETTERS[bytes[0] >> 6];
  const firstDigit = (bytes[0] >> 4) & 0x03;
  const digits = `${(bytes[0] & 0x0f).toString(16)}${(bytes[1] >> 4).toString(16)}${(bytes[1] & 0x0f).toString(16)}`.toUpperCase();
  const status = bytes[2];
  return {
    code: `${letter}${firstDigit}${digits}`,
    letter,
    firstDigit,
    digits,
    status,
    statusBits: decodeDtcStatus(status),
  };
}

/** @param {number} status */
export function decodeDtcStatus(status) {
  return {
    testFailed: (status & 0x01) !== 0,
    testFailedThisOperationCycle: (status & 0x02) !== 0,
    pendingDtc: (status & 0x04) !== 0,
    confirmedDtc: (status & 0x08) !== 0,
    testNotCompletedSinceLastClear: (status & 0x10) !== 0,
    testFailedSinceLastClear: (status & 0x20) !== 0,
    testNotCompletedThisOperationCycle: (status & 0x40) !== 0,
    warningIndicatorRequested: (status & 0x80) !== 0,
  };
}
