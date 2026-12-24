/**
 * I2C, SMBus and PMBus codecs plus a transaction-level bus model.
 *
 * This module models the protocol, not the electrical layer: addresses,
 * START/STOP framing, per-byte ACK/NACK, clock stretching, 7-bit and 10-bit
 * addressing, and an addressable device model. A controller driver supplies
 * the bytes; a test supplies a `Uint8Array` or a device object.
 *
 * SMBus builders return the bytes that follow the address phase (command and
 * data), with the optional packet error code (PEC) as a CRC-8. Word values are
 * little-endian, as required by the SMBus specification.
 */

import { concatBytes, toBytes } from '../stdlib/bytes.js';
import { crc8Smbus } from './crc.js';
import { WireFormatError, WireProtocolError } from '../errors.js';

export const I2C_SPEED = Object.freeze({
  STANDARD: 100_000,
  FAST: 400_000,
  FAST_PLUS: 1_000_000,
  HIGH: 3_400_000,
});

export const I2C_DIRECTION = Object.freeze({ WRITE: 0, READ: 1 });
export const SMBUS_MAX_BLOCK = 32;

/**
 * Classify a 7-bit I2C address. The reserved ranges are from the I2C-bus
 * specification (general call, CBUS, Hs-mode master codes, 10-bit prefix).
 *
 * @param {number} address
 * @returns {'general-call'|'cbus'|'hs-mode'|'smbus'|'ten-bit-prefix'|'reserved'|'normal'}
 */
export function i2cAddressKind(address) {
  if (!Number.isInteger(address) || address < 0 || address > 0x7f) {
    throw new RangeError(`7-bit I2C address must be 0..127 (got ${address})`);
  }
  if (address === 0x00) return 'general-call';
  if (address === 0x01) return 'cbus';
  if (address >= 0x02 && address <= 0x07) return 'reserved';
  if (address === 0x08) return 'smbus';
  if (address >= 0x09 && address <= 0x0f) return 'reserved';
  if (address >= 0x10 && address <= 0x1f) return 'reserved';
  if (address >= 0x78 && address <= 0x7b) return 'ten-bit-prefix';
  if (address >= 0x7c) return 'reserved';
  return 'normal';
}

/**
 * True when the address is in a range a normal slave may not claim.
 *
 * @param {number} address
 * @param {boolean} [tenBit]
 * @returns {boolean}
 */
export function isReservedI2cAddress(address, tenBit = false) {
  if (tenBit) {
    if (!Number.isInteger(address) || address < 0 || address > 0x3ff) {
      throw new RangeError(`10-bit I2C address must be 0..1023 (got ${address})`);
    }
    return false;
  }
  return i2cAddressKind(address) !== 'normal';
}

/**
 * Encode the address phase.
 *
 * @param {number} address 7-bit or 10-bit address
 * @param {{tenBit?: boolean, read?: boolean}} [opts]
 * @returns {Uint8Array} one byte for 7-bit, two bytes for 10-bit
 */
export function encodeI2cAddress(address, opts = {}) {
  const tenBit = opts.tenBit ?? false;
  const read = opts.read ?? false;
  if (tenBit) {
    if (!Number.isInteger(address) || address < 0 || address > 0x3ff) {
      throw new WireFormatError(`10-bit I2C address must be 0..1023 (got ${address})`, {
        field: 'address',
      });
    }
    return new Uint8Array([
      0xf0 | ((address >> 7) & 0x06) | (read ? 1 : 0),
      address & 0xff,
    ]);
  }
  if (!Number.isInteger(address) || address < 0 || address > 0x7f) {
    throw new WireFormatError(`7-bit I2C address must be 0..127 (got ${address})`, {
      field: 'address',
    });
  }
  return new Uint8Array([(address << 1) | (read ? 1 : 0)]);
}

/**
 * Decode the first one or two bytes of an address phase.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {{address: number, tenBit: boolean, read: boolean, length: number}}
 */
export function decodeI2cAddress(input) {
  const bytes = toBytes(input);
  if (bytes.length === 0) {
    throw new WireFormatError('an I2C address phase needs at least one byte');
  }
  const first = bytes[0];
  if ((first & 0xf8) === 0xf0) {
    if (bytes.length < 2) {
      throw new WireFormatError('a 10-bit I2C address needs two bytes', { offset: 0 });
    }
    return {
      address: ((first & 0x06) << 7) | bytes[1],
      tenBit: true,
      read: (first & 1) !== 0,
      length: 2,
    };
  }
  return { address: first >> 1, tenBit: false, read: (first & 1) !== 0, length: 1 };
}

/**
 * Resolve the winning master when several transmit different bit sequences
 * simultaneously. I2C is open-drain, so a zero dominates a one; a master that
 * drove a one and observed a zero loses.
 *
 * @param {Array<Uint8Array|ArrayBuffer|ArrayBufferView|number[]>} sequences
 * @returns {{winner: number, bit: number|null}} `bit` is the MSB-first position
 *   where the losers diverged, or null when the sequences are identical.
 */
export function arbitrateI2c(sequences) {
  if (!Array.isArray(sequences) || sequences.length === 0) {
    throw new TypeError('arbitrateI2c needs at least one bit sequence');
  }
  const streams = sequences.map((value) => toBytes(value));
  /** @param {Uint8Array} stream @param {number} bit */
  const bitAt = (stream, bit) => {
    const byte = bit >> 3;
    if (byte >= stream.length) return 1;
    return (stream[byte] >> (7 - (bit & 7))) & 1;
  };
  let alive = streams.map((_, index) => index);
  for (let bit = 0; ; bit++) {
    let zero = false;
    let one = false;
    for (const index of alive) {
      if (bitAt(streams[index], bit) === 0) zero = true;
      else one = true;
    }
    if (zero && one) {
      alive = alive.filter((index) => bitAt(streams[index], bit) === 0);
      if (alive.length === 1) return { winner: alive[0], bit };
      continue;
    }
    const exhausted = alive.every((index) => (bit >> 3) >= streams[index].length);
    if (exhausted) return { winner: alive[0], bit: null };
  }
}

/** One device on an I2C bus. Override the hooks or provide a model. */
export class I2cDevice {
  /**
   * @param {number} address
   * @param {{tenBit?: boolean, name?: string, clockStretchCycles?: number}} [opts]
   */
  constructor(address, opts = {}) {
    this.address = address;
    this.tenBit = opts.tenBit ?? false;
    this.name = opts.name ?? `i2c@0x${address.toString(16)}`;
    this.clockStretchCycles = opts.clockStretchCycles ?? 0;
    if (!Number.isInteger(this.clockStretchCycles) || this.clockStretchCycles < 0) {
      throw new RangeError(`${this.name}: clockStretchCycles must be a non-negative integer`);
    }
    isReservedI2cAddress(address, this.tenBit);
  }

  /** @param {Record<string, any>} _context */
  onStart(_context) {}

  /** @param {Record<string, any>} _context */
  onStop(_context) {}

  /**
   * @param {number} _byte
   * @param {Record<string, any>} _context
   * @returns {boolean} true to ACK, false to NACK
   */
  writeByte(_byte, _context) {
    return true;
  }

  /**
   * @param {Record<string, any>} _context
   * @returns {number}
   */
  readByte(_context) {
    return 0xff;
  }
}

/**
 * A transaction-level I2C bus. Devices ACK per byte and may stretch the clock;
 * the bus records every event so tests and traces can assert on framing.
 */
export class I2cBus {
  /**
   * @param {{
   *   clockHz?: number,
   *   onClockStretch?: (cycles: number, device: I2cDevice) => void,
   *   onEvent?: (event: Record<string, any>) => void,
   * }} [opts]
   */
  constructor(opts = {}) {
    this.clockHz = opts.clockHz ?? I2C_SPEED.STANDARD;
    if (!Number.isFinite(this.clockHz) || this.clockHz <= 0) {
      throw new RangeError(`I2C clock must be a positive frequency (got ${this.clockHz})`);
    }
    this.onClockStretch = opts.onClockStretch ?? null;
    this.onEvent = opts.onEvent ?? null;
    /** @type {Map<string, I2cDevice>} */
    this.devices = new Map();
  }

  /** @param {I2cDevice} device */
  addDevice(device) {
    const key = this.deviceKey(device.address, device.tenBit);
    if (this.devices.has(key)) {
      throw new WireProtocolError(
        `I2C address 0x${device.address.toString(16)} is already in use`,
        { address: device.address },
      );
    }
    this.devices.set(key, device);
    return device;
  }

  /** @param {number} address @param {boolean} [tenBit] */
  removeDevice(address, tenBit = false) {
    return this.devices.delete(this.deviceKey(address, tenBit));
  }

  /** @param {number} address @param {boolean} [tenBit] @returns {I2cDevice|undefined} */
  getDevice(address, tenBit = false) {
    return this.devices.get(this.deviceKey(address, tenBit));
  }

  /** @param {number} address @param {boolean} tenBit */
  deviceKey(address, tenBit) {
    return `${tenBit ? '10' : '7'}:${address}`;
  }

  /**
   * Probe for an ACK without writing data.
   *
   * @param {number} address
   * @param {{tenBit?: boolean}} [opts]
   * @returns {boolean}
   */
  probe(address, opts = {}) {
    return this.transaction({ address, tenBit: opts.tenBit, write: [], read: 0 }).acked;
  }

  /** @param {number} address @param {Uint8Array|number[]} data @param {{tenBit?: boolean}} [opts] */
  write(address, data, opts = {}) {
    return this.transaction({ address, tenBit: opts.tenBit, write: data, read: 0 });
  }

  /**
   * Read bytes. A `write` phase is optional; when present it is transmitted
   * before the repeated START and the read address phase.
   *
   * @param {number} address
   * @param {number} length
   * @param {{tenBit?: boolean, write?: Uint8Array|number[]}} [opts]
   */
  read(address, length, opts = {}) {
    return this.transaction({
      address,
      tenBit: opts.tenBit,
      write: opts.write ?? [],
      read: length,
    });
  }

  /**
   * Combined write/read transfer (repeated START).
   *
   * @param {number} address
   * @param {Uint8Array|number[]} writeData
   * @param {number} readLength
   * @param {{tenBit?: boolean}} [opts]
   */
  writeRead(address, writeData, readLength, opts = {}) {
    return this.transaction({
      address,
      tenBit: opts.tenBit,
      write: writeData,
      read: readLength,
    });
  }

  /**
   * @param {{
   *   address: number,
   *   tenBit?: boolean,
   *   write?: Uint8Array|ArrayBuffer|ArrayBufferView|number[],
   *   read?: number,
   * }} transaction
   * @returns {{
   *   address: number, tenBit: boolean, acked: boolean, bytesWritten: number,
   *   data: Uint8Array, stretchedCycles: number, events: Array<Record<string, any>>,
   * }}
   */
  transaction(transaction) {
    const address = transaction.address;
    const tenBit = transaction.tenBit ?? false;
    const writeBytes = toBytes(transaction.write ?? []);
    const readLength = transaction.read ?? 0;
    if (!Number.isInteger(readLength) || readLength < 0) {
      throw new RangeError(`read length must be a non-negative integer (got ${readLength})`);
    }
    const device = this.getDevice(address, tenBit);
    /** @type {Array<Record<string, any>>} */
    const events = [];
    const result = {
      address,
      tenBit,
      acked: false,
      bytesWritten: 0,
      data: new Uint8Array(0),
      stretchedCycles: 0,
      events,
    };
    const emit = (event) => {
      events.push(event);
      this.onEvent?.(event);
    };

    if (!device) {
      emit({ type: 'nack', reason: 'no-device', address });
      return result;
    }

    const context = {
      bus: this,
      device,
      address,
      tenBit,
      events,
      stretch: (cycles) => {
        if (!Number.isInteger(cycles) || cycles < 0) {
          throw new RangeError(`${device.name}: clock stretch must be a non-negative integer`);
        }
        result.stretchedCycles += cycles;
        emit({ type: 'stretch', cycles });
        this.onClockStretch?.(cycles, device);
      },
    };

    emit({ type: 'start', address, tenBit });
    device.onStart({ ...context, read: false });
    for (let i = 0; i < writeBytes.length; i++) {
      const byte = writeBytes[i];
      const ack = device.writeByte(byte, { ...context, first: i === 0, last: i === writeBytes.length - 1 });
      emit({ type: 'write', byte, ack });
      if (!ack) {
        emit({ type: 'nack', byte, index: i });
        device.onStop({ ...context, read: false });
        emit({ type: 'stop', address });
        return result;
      }
      result.bytesWritten++;
    }

    if (readLength > 0) {
      if (writeBytes.length > 0) emit({ type: 'repeated-start', address, read: true });
      device.onStart({ ...context, read: true });
      const data = new Uint8Array(readLength);
      for (let i = 0; i < readLength; i++) {
        data[i] = device.readByte({ ...context, index: i, last: i === readLength - 1 }) & 0xff;
        emit({ type: 'read', byte: data[i], index: i });
      }
      result.data = data;
    }

    device.onStop({ ...context, read: readLength > 0 });
    emit({ type: 'stop', address });
    result.acked = true;
    return result;
  }
}

/**
 * 24Cxx-style I2C EEPROM. Writes are buffered until STOP and wrap inside the
 * selected page; reads advance the internal address counter across the whole
 * device.
 */
export class I2cEeprom24xx extends I2cDevice {
  /**
   * @param {{
   *   address?: number,
   *   size?: number,
   *   pageSize?: number,
   *   addressBytes?: 1|2,
   *   name?: string,
   *   tenBit?: boolean,
   *   writeProtected?: boolean,
   * }} [opts]
   */
  constructor(opts = {}) {
    const size = opts.size ?? 256;
    super(opts.address ?? 0x50, { name: opts.name ?? `24xx@${size}`, tenBit: opts.tenBit });
    if (!Number.isInteger(size) || size <= 0 || size > 0x10000) {
      throw new RangeError(`EEPROM size must be 1..65536 bytes (got ${size})`);
    }
    const pageSize = opts.pageSize ?? 8;
    if (!Number.isInteger(pageSize) || pageSize <= 0 || pageSize > size) {
      throw new RangeError(`EEPROM page size must be 1..${size} bytes (got ${pageSize})`);
    }
    this.size = size;
    this.pageSize = pageSize;
    this.addressBytes = opts.addressBytes ?? (size > 256 ? 2 : 1);
    if (this.addressBytes !== 1 && this.addressBytes !== 2) {
      throw new RangeError(`EEPROM addressBytes must be 1 or 2 (got ${this.addressBytes})`);
    }
    this.memory = new Uint8Array(size);
    this.pointer = 0;
    this.writeProtected = opts.writeProtected ?? false;
    this.addressSeen = 0;
    this.pageStart = 0;
    /** @type {number[]} */
    this.pending = [];
  }

  /** @param {Uint8Array|number[]} bytes @param {number} [offset] */
  load(bytes, offset = 0) {
    const data = toBytes(bytes);
    if (offset < 0 || offset + data.length > this.size) {
      throw new RangeError(`EEPROM load of ${data.length} bytes at ${offset} exceeds ${this.size}`);
    }
    this.memory.set(data, offset);
    return this;
  }

  /** @returns {Uint8Array} */
  dump() {
    return this.memory.slice();
  }

  /** @param {Record<string, any>} _context */
  onStart(_context) {
    this.addressSeen = 0;
    this.pending = [];
  }

  /**
   * @param {number} byte
   * @param {Record<string, any>} _context
   * @returns {boolean}
   */
  writeByte(byte, _context) {
    if (this.addressSeen < this.addressBytes) {
      this.pointer = this.addressBytes === 1
        ? byte % this.size
        : ((this.pointer << 8) | byte) % this.size;
      this.addressSeen++;
      if (this.addressSeen === this.addressBytes) this.pageStart = this.pointer;
      return true;
    }
    if (this.writeProtected) return false;
    this.pending.push(byte);
    return true;
  }

  /** @param {Record<string, any>} _context */
  onStop(_context) {
    if (this.pending.length === 0) return;
    // Page writes roll over inside the fixed page that contains the start
    // address; they do not walk past the page boundary.
    const pageBase = this.pageStart - (this.pageStart % this.pageSize);
    const startOffset = this.pageStart % this.pageSize;
    for (let i = 0; i < this.pending.length; i++) {
      const offset = pageBase + ((startOffset + i) % this.pageSize);
      this.memory[offset % this.size] = this.pending[i];
    }
    this.pointer = pageBase + ((startOffset + this.pending.length) % this.pageSize);
    this.pointer %= this.size;
    this.pending = [];
  }

  /** @param {Record<string, any>} _context @returns {number} */
  readByte(_context) {
    const value = this.memory[this.pointer % this.size];
    this.pointer = (this.pointer + 1) % this.size;
    return value;
  }
}

/**
 * A simple register file: the first written byte selects the register and
 * subsequent bytes auto-increment, which is the common sensor/RTC model.
 */
export class I2cRegisterFile extends I2cDevice {
  /**
   * @param {number} address
   * @param {{size?: number, registers?: Uint8Array|number[]|Map<number, number>, name?: string, tenBit?: boolean}} [opts]
   */
  constructor(address, opts = {}) {
    super(address, { name: opts.name ?? `regs@0x${address.toString(16)}`, tenBit: opts.tenBit });
    this.size = opts.size ?? 256;
    if (!Number.isInteger(this.size) || this.size <= 0) {
      throw new RangeError(`register file size must be a positive integer (got ${this.size})`);
    }
    this.registers = new Uint8Array(this.size);
    this.pointer = 0;
    this.selected = false;
    if (opts.registers instanceof Map) {
      for (const [index, value] of opts.registers) this.registers[index] = value;
    } else if (opts.registers !== undefined) {
      this.registers.set(toBytes(opts.registers), 0);
    }
  }

  /** @param {Record<string, any>} _context */
  onStart(_context) {
    this.selected = false;
  }

  /** @param {number} byte @param {Record<string, any>} _context @returns {boolean} */
  writeByte(byte, _context) {
    if (!this.selected) {
      this.pointer = byte % this.size;
      this.selected = true;
      return true;
    }
    this.registers[this.pointer % this.size] = byte;
    this.pointer = (this.pointer + 1) % this.size;
    return true;
  }

  /** @param {Record<string, any>} _context @returns {number} */
  readByte(_context) {
    const value = this.registers[this.pointer % this.size];
    this.pointer = (this.pointer + 1) % this.size;
    return value;
  }
}

/**
 * SMBus packet error code over all bytes of the transaction except the PEC
 * itself (address bytes included when the caller passes the captured bytes).
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} bytes
 * @returns {number}
 */
export function smbusPec(bytes) {
  return crc8Smbus(bytes);
}

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} bytes
 * @returns {Uint8Array}
 */
export function appendSmbusPec(bytes) {
  const data = toBytes(bytes);
  const out = new Uint8Array(data.length + 1);
  out.set(data);
  out[data.length] = smbusPec(data);
  return out;
}

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} bytes
 * @returns {boolean}
 */
export function verifySmbusPec(bytes) {
  const data = toBytes(bytes);
  if (data.length === 0) return false;
  return smbusPec(data.subarray(0, data.length - 1)) === data[data.length - 1];
}

/** @param {number} value @returns {Uint8Array} */
function wordLE(value) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new WireFormatError(`SMBus word must be 0..65535 (got ${value})`, { field: 'word' });
  }
  return new Uint8Array([value & 0xff, (value >> 8) & 0xff]);
}

/** @param {Uint8Array} bytes @returns {number} */
function readWordLE(bytes) {
  if (bytes.length < 2) {
    throw new WireFormatError('SMBus word needs two bytes', { field: 'word' });
  }
  return bytes[0] | (bytes[1] << 8);
}

/** @param {number} command @returns {number} */
function checkCommand(command) {
  if (!Number.isInteger(command) || command < 0 || command > 0xff) {
    throw new WireFormatError(`SMBus command must be 0..255 (got ${command})`, {
      field: 'command',
    });
  }
  return command;
}

/** @returns {Uint8Array} */
export function encodeSmbusQuickCommand() {
  return new Uint8Array(0);
}

/** @param {number} value */
export function encodeSmbusSendByte(value) {
  return new Uint8Array([checkCommand(value)]);
}

/** @param {Uint8Array|number[]} bytes @returns {number} */
export function decodeSmbusSendByte(bytes) {
  const data = toBytes(bytes);
  if (data.length !== 1) throw new WireFormatError('SMBus send byte needs exactly one byte');
  return data[0];
}

/** @param {number} command @param {number} value */
export function encodeSmbusWriteByte(command, value) {
  return new Uint8Array([checkCommand(command), checkCommand(value)]);
}

/** @param {Uint8Array|number[]} bytes @returns {{command: number, value: number}} */
export function decodeSmbusWriteByte(bytes) {
  const data = toBytes(bytes);
  if (data.length !== 2) throw new WireFormatError('SMBus write byte needs two bytes');
  return { command: data[0], value: data[1] };
}

/** @param {number} command */
export function encodeSmbusReadByte(command) {
  return new Uint8Array([checkCommand(command)]);
}

/** @param {number} command @param {number} value */
export function encodeSmbusWriteWord(command, value) {
  return concatBytes([checkCommand(command)], wordLE(value));
}

/** @param {Uint8Array|number[]} bytes @returns {{command: number, value: number}} */
export function decodeSmbusWriteWord(bytes) {
  const data = toBytes(bytes);
  if (data.length !== 3) throw new WireFormatError('SMBus write word needs three bytes');
  return { command: data[0], value: readWordLE(data.subarray(1)) };
}

/** @param {number} command */
export function encodeSmbusReadWord(command) {
  return new Uint8Array([checkCommand(command)]);
}

/** @param {Uint8Array|number[]} bytes @returns {number} */
export function decodeSmbusReadWord(bytes) {
  const data = toBytes(bytes);
  if (data.length !== 2) throw new WireFormatError('SMBus read word needs two bytes');
  return readWordLE(data);
}

/** @param {number} command @param {Uint8Array|number[]} block */
export function encodeSmbusBlockWrite(command, block) {
  const data = toBytes(block);
  if (data.length > SMBUS_MAX_BLOCK) {
    throw new WireFormatError(
      `SMBus block is limited to ${SMBUS_MAX_BLOCK} bytes (got ${data.length})`,
      { field: 'block' },
    );
  }
  return concatBytes([checkCommand(command), Uint8Array.of(data.length)], data);
}

/** @param {Uint8Array|number[]} bytes @returns {{command: number, block: Uint8Array}} */
export function decodeSmbusBlockWrite(bytes) {
  const data = toBytes(bytes);
  if (data.length < 2) throw new WireFormatError('SMBus block write needs a command and count');
  const count = data[1];
  if (count > SMBUS_MAX_BLOCK) {
    throw new WireFormatError(`SMBus block count ${count} exceeds ${SMBUS_MAX_BLOCK}`, {
      offset: 1,
    });
  }
  if (data.length !== count + 2) {
    throw new WireFormatError(
      `SMBus block write declares ${count} bytes but carries ${data.length - 2}`,
      { offset: 1 },
    );
  }
  return { command: data[0], block: data.slice(2) };
}

/** @param {number} command */
export function encodeSmbusReadBlock(command) {
  return new Uint8Array([checkCommand(command)]);
}

/** @param {Uint8Array|number[]} bytes @returns {Uint8Array} */
export function decodeSmbusReadBlock(bytes) {
  const data = toBytes(bytes);
  if (data.length < 1) throw new WireFormatError('SMBus block read needs a count byte');
  const count = data[0];
  if (count > SMBUS_MAX_BLOCK) {
    throw new WireFormatError(`SMBus block count ${count} exceeds ${SMBUS_MAX_BLOCK}`, {
      offset: 0,
    });
  }
  if (data.length !== count + 1) {
    throw new WireFormatError(
      `SMBus block read declares ${count} bytes but carries ${data.length - 1}`,
      { offset: 0 },
    );
  }
  return data.slice(1);
}

/** @param {number} command @param {number} value */
export function encodeSmbusProcessCall(command, value) {
  return encodeSmbusWriteWord(command, value);
}

/** @param {Uint8Array|number[]} bytes @returns {number} */
export function decodeSmbusProcessCall(bytes) {
  return decodeSmbusReadWord(bytes);
}

/** @param {number} command @param {Uint8Array|number[]} block */
export function encodeSmbusBlockProcessCall(command, block) {
  return encodeSmbusBlockWrite(command, block);
}

/** @param {Uint8Array|number[]} bytes @returns {Uint8Array} */
export function decodeSmbusBlockProcessCall(bytes) {
  return decodeSmbusReadBlock(bytes);
}
