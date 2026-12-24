/**
 * 1-Wire bus model and device codecs.
 *
 * The model is transaction-level but bit-accurate where the protocol needs it:
 * reset/presence, ROM commands (READ/MATCH/SKIP/SEARCH), the ROM-search state
 * machine, and device function commands. Devices participate in the search by
 * driving their ROM bits; the master resolves bit discrepancies exactly like
 * the Dallas/Maxim search algorithm.
 *
 * Included:
 *   - `OneWireRom` / `parseOneWireRom`: 64-bit ROM with the Dallas CRC-8.
 *   - `OneWireDevice`: base class for slaves.
 *   - `OneWireBus`: reset, read/write bits and bytes, ROM search.
 *   - `Ds18b20`: temperature sensor with scratchpad, alarm registers,
 *     resolution configuration, convert/copy/recall commands.
 *
 * No electrical timing is simulated. `reset()` reports presence; bit slots are
 * logical operations.
 */

import { toBytes } from '../stdlib/bytes.js';
import { crc8Maxim } from './crc.js';
import { WireFormatError, WireProtocolError } from '../errors.js';

export const ONEWIRE_ROM = Object.freeze({
  READ_ROM: 0x33,
  MATCH_ROM: 0x55,
  SKIP_ROM: 0xcc,
  ALARM_SEARCH: 0xec,
  SEARCH_ROM: 0xf0,
  OVERDRIVE_SKIP_ROM: 0x3c,
  OVERDRIVE_MATCH_ROM: 0x69,
});

export const ONEWIRE_FAMILY = Object.freeze({
  DS18S20: 0x10,
  DS1822: 0x22,
  DS18B20: 0x28,
  DS28EA00: 0x42,
  DS2431: 0x2d,
  DS2408: 0x29,
});

const ROM_BITS = 64;

/** @param {number} value @param {number} bits */
function requireInteger(value, min, max, field) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new WireFormatError(`${field} must be ${min}..${max} (got ${value})`, { field });
  }
  return value;
}

/**
 * Parse and validate a 64-bit 1-Wire ROM code.
 *
 * The ROM layout is family code, six serial bytes (least-significant first) and
 * a CRC-8/Maxim over the first seven bytes.
 */
export class OneWireRom {
  /** @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input */
  constructor(input) {
    const bytes = toBytes(input);
    if (bytes.length !== 8) {
      throw new WireFormatError(`a 1-Wire ROM is exactly 8 bytes (got ${bytes.length})`, {
        field: 'rom',
      });
    }
    this.bytes = bytes.slice();
    this.family = this.bytes[0];
    this.crc = this.bytes[7];
    this.computedCrc = crc8Maxim(this.bytes.subarray(0, 7));
    this.crcValid = this.crc === this.computedCrc;
    let serial = 0n;
    for (let i = 6; i >= 1; i--) serial = (serial << 8n) | BigInt(this.bytes[i]);
    this.serial = serial;
    this.serialHex = serial.toString(16).padStart(12, '0');
  }

  /** @returns {string} `28-000005e2fdc3` style identifier */
  toString() {
    return `${this.family.toString(16).padStart(2, '0')}-${this.serialHex}`;
  }

  /** @returns {boolean} */
  get isTemperatureSensor() {
    return this.family === ONEWIRE_FAMILY.DS18B20 ||
      this.family === ONEWIRE_FAMILY.DS18S20 ||
      this.family === ONEWIRE_FAMILY.DS1822;
  }
}

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {OneWireRom}
 */
export function parseOneWireRom(input) {
  return new OneWireRom(input);
}

/**
 * Build a valid ROM code from a family code and 48-bit serial number.
 * @param {number} family
 * @param {number|bigint|string} serial
 * @returns {Uint8Array}
 */
export function buildOneWireRom(family, serial) {
  requireInteger(family, 0, 0xff, 'family');
  const value = typeof serial === 'bigint' ? serial : BigInt(serial);
  if (value < 0n || value > 0xffffffffffffn) {
    throw new RangeError(`1-Wire serial must fit in 48 bits (got ${serial})`);
  }
  const bytes = new Uint8Array(8);
  bytes[0] = family;
  for (let i = 1; i <= 6; i++) {
    bytes[i] = Number((value >> BigInt(8 * (i - 1))) & 0xffn);
  }
  bytes[7] = crc8Maxim(bytes.subarray(0, 7));
  return bytes;
}

/** Base class for a device on the 1-Wire bus. */
export class OneWireDevice {
  /** @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]|OneWireRom} rom */
  constructor(rom) {
    this.rom = rom instanceof OneWireRom ? rom : new OneWireRom(rom);
    this.bytes = this.rom.bytes;
    this.family = this.rom.family;
    this.selected = false;
    this.searchParticipating = false;
  }

  /** @returns {boolean} */
  presence() {
    return true;
  }

  /** @returns {boolean} true when ALARM SEARCH should include this device */
  alarmActive() {
    return false;
  }

  /** @param {number} index 0..63, least-significant ROM bit first */
  romBit(index) {
    return (this.bytes[index >> 3] >> (index & 7)) & 1;
  }

  reset() {
    this.selected = false;
    this.searchParticipating = false;
  }

  onSelect() {}
  onDeselect() {}

  /**
   * Handle a device-specific function command.
   * @param {number} _command
   * @returns {'read'|'write'|'idle'|number} `number` is the number of bytes the
   *   command expects/returns; `read`/`write` use `this.commandLength`.
   */
  onCommand(_command) {
    return 'idle';
  }

  /**
   * Write one function-data byte.
   * @param {number} _byte
   */
  writeByte(_byte) {}

  /**
   * Read one function-data byte.
   * @returns {number}
   */
  readByte() {
    return 0xff;
  }
}

/**
 * A transaction-level 1-Wire bus. All masters share the same open-drain line.
 */
export class OneWireBus {
  constructor() {
    /** @type {OneWireDevice[]} */
    this.devices = [];
    this.mode = 'idle';
    this.commandBits = 0;
    this.commandValue = 0;
    this.matchIndex = 0;
    this.searchIndex = 0;
    this.readIndex = 0;
    this.romBuffer = null;
    this.selected = [];
    this.functionBytes = [];
    this.functionLength = 0;
    this.functionIndex = 0;
    this.functionReadBuffer = [];
    this.overdrive = false;
    this.lastResetPresence = false;
    this.events = [];
  }

  /** @param {OneWireDevice} device */
  addDevice(device) {
    if (!(device instanceof OneWireDevice)) {
      throw new TypeError('addDevice expects a OneWireDevice');
    }
    if (this.devices.some((existing) => existing.rom.bytes.every((b, i) => b === device.rom.bytes[i]))) {
      throw new WireProtocolError(`1-Wire ROM ${device.rom} is already on the bus`);
    }
    this.devices.push(device);
    return device;
  }

  /** @param {Uint8Array|OneWireRom|string} rom */
  removeDevice(rom) {
    const target = typeof rom === 'string' ? rom.toLowerCase() : null;
    const index = this.devices.findIndex((device) => {
      if (target !== null) return device.rom.toString() === target;
      const bytes = rom instanceof OneWireRom ? rom.bytes : toBytes(rom);
      return device.rom.bytes.every((b, i) => b === bytes[i]);
    });
    if (index < 0) return false;
    this.devices.splice(index, 1);
    return true;
  }

  /** @param {Uint8Array|OneWireRom|string} rom @returns {OneWireDevice|undefined} */
  findDevice(rom) {
    const target = typeof rom === 'string' ? rom.toLowerCase() : null;
    return this.devices.find((device) => {
      if (target !== null) return device.rom.toString() === target;
      const bytes = rom instanceof OneWireRom ? rom.bytes : toBytes(rom);
      return device.rom.bytes.every((b, i) => b === bytes[i]);
    });
  }

  /** Reset the bus and return whether at least one device asserted presence. */
  reset() {
    for (const device of this.devices) {
      device.reset();
      device.searchParticipating = false;
    }
    this.mode = 'rom-command';
    this.commandBits = 0;
    this.commandValue = 0;
    this.matchIndex = 0;
    this.matchCandidates = [];
    this.searchIndex = 0;
    this.readIndex = 0;
    this.romBuffer = null;
    this.selected = [];
    this.functionBytes = [];
    this.functionLength = 0;
    this.functionIndex = 0;
    this.functionReadBuffer = [];
    this.overdrive = false;
    const presence = this.devices.some((device) => device.presence());
    this.lastResetPresence = presence;
    this.events.push({ type: 'reset', presence });
    return presence;
  }

  /** Convenience predicate. */
  presence() {
    return this.devices.length > 0;
  }

  /** @param {number} bit */
  writeBit(bit) {
    const value = bit ? 1 : 0;
    switch (this.mode) {
      case 'rom-command':
        this.collectRomCommandBit(value);
        return;
      case 'match':
        this.matchRomBit(value);
        return;
      case 'search':
        this.searchDirection(value);
        return;
      case 'read-rom':
        // The master clocks a read slot; the slave drives the line.
        return;
      case 'function-command':
        this.collectFunctionCommandBit(value);
        return;
      case 'function-write':
        this.functionBytes.push(value);
        if (this.functionBytes.length === 8) {
          const byte = bitsToByte(this.functionBytes);
          this.functionBytes = [];
          for (const device of this.selected) device.writeByte(byte);
          this.functionIndex++;
          if (this.functionLength !== null && this.functionIndex >= this.functionLength) {
            this.mode = 'function-idle';
          }
        }
        return;
      case 'function-read':
        // Read slots do not consume data; `readBit` drains the cached byte.
        return;
      case 'function-idle':
      case 'idle':
        return;
      default:
        throw new WireProtocolError(`1-Wire bus is in unknown mode ${this.mode}`);
    }
  }

  /** @returns {number} 0 or 1 */
  readBit() {
    switch (this.mode) {
      case 'rom-command':
        return 1;
      case 'search': {
        let value = 1;
        for (const device of this.devices) {
          if (device.searchParticipating) value &= device.romBit(this.searchIndex);
        }
        return value;
      }
      case 'read-rom': {
        const device = this.selected[0];
        const bit = device ? device.romBit(this.readIndex) : 1;
        this.readIndex++;
        return bit;
      }
      case 'function-read': {
        if (this.functionReadBuffer.length === 0) {
          if (this.functionIndex >= this.functionLength) return 1;
          let byte = 0xff;
          if (this.selected.length === 1) byte = this.selected[0].readByte();
          else if (this.selected.length > 1) {
            byte = 0xff;
            for (const device of this.selected) byte &= device.readByte();
          }
          this.functionReadBuffer = byteToBits(byte);
          this.functionIndex++;
        }
        return this.functionReadBuffer.shift() ?? 1;
      }
      case 'function-write':
      case 'function-idle':
      case 'function-command':
      case 'match':
      case 'idle':
        return 1;
      default:
        throw new WireProtocolError(`1-Wire bus is in unknown mode ${this.mode}`);
    }
  }

  /** @param {number} byte */
  writeByte(byte) {
    requireInteger(byte, 0, 0xff, 'byte');
    for (let i = 0; i < 8; i++) this.writeBit((byte >> i) & 1);
  }

  /** @returns {number} */
  readByte() {
    let value = 0;
    for (let i = 0; i < 8; i++) value |= this.readBit() << i;
    return value;
  }

  /** @param {number} bit */
  collectRomCommandBit(bit) {
    this.commandValue |= bit << this.commandBits;
    this.commandBits++;
    if (this.commandBits === 8) {
      const command = this.commandValue;
      this.commandBits = 0;
      this.commandValue = 0;
      this.dispatchRomCommand(command);
    }
  }

  /** @param {number} command */
  dispatchRomCommand(command) {
    this.events.push({ type: 'rom-command', command });
    switch (command) {
      case ONEWIRE_ROM.READ_ROM:
        if (this.devices.length !== 1) {
          throw new WireProtocolError(
            `READ ROM requires exactly one device (bus has ${this.devices.length})`,
          );
        }
        this.selected = [this.devices[0]];
        this.selected[0].selected = true;
        this.readIndex = 0;
        this.mode = 'read-rom';
        return;
      case ONEWIRE_ROM.MATCH_ROM:
        this.mode = 'match';
        this.matchIndex = 0;
        this.matchCandidates = this.devices.slice();
        this.romBuffer = new Uint8Array(8);
        return;
      case ONEWIRE_ROM.SKIP_ROM:
      case ONEWIRE_ROM.OVERDRIVE_SKIP_ROM:
        this.overdrive = command === ONEWIRE_ROM.OVERDRIVE_SKIP_ROM;
        this.selected = this.devices.slice();
        for (const device of this.selected) {
          device.selected = true;
          device.onSelect();
        }
        this.mode = 'function-command';
        return;
      case ONEWIRE_ROM.OVERDRIVE_MATCH_ROM:
        this.overdrive = true;
        this.mode = 'match';
        this.matchIndex = 0;
        this.matchCandidates = this.devices.slice();
        this.romBuffer = new Uint8Array(8);
        return;
      case ONEWIRE_ROM.SEARCH_ROM:
        this.startSearch(false);
        return;
      case ONEWIRE_ROM.ALARM_SEARCH:
        this.startSearch(true);
        return;
      default:
        throw new WireProtocolError(`unknown 1-Wire ROM command 0x${command.toString(16)}`, {
          command,
        });
    }
  }

  /** @param {boolean} alarmOnly */
  startSearch(alarmOnly) {
    this.mode = 'search';
    this.searchIndex = 0;
    for (const device of this.devices) {
      device.searchParticipating = !alarmOnly || device.alarmActive();
    }
  }

  /** @param {number} bit */
  matchRomBit(bit) {
    this.matchCandidates = this.matchCandidates.filter(
      (device) => device.romBit(this.matchIndex) === bit,
    );
    this.romBuffer[this.matchIndex >> 3] |= bit << (this.matchIndex & 7);
    this.matchIndex++;
    if (this.matchIndex === ROM_BITS) this.finishMatch();
  }

  finishMatch() {
    if (this.matchCandidates.length === 0) {
      this.selected = [];
      this.mode = 'idle';
      return;
    }
    if (this.matchCandidates.length > 1) {
      throw new WireProtocolError('MATCH ROM matched more than one device');
    }
    this.selected = this.matchCandidates;
    this.selected[0].selected = true;
    this.selected[0].onSelect();
    this.mode = 'function-command';
  }

  /** @param {number} bit direction chosen by the master during a search */
  searchDirection(bit) {
    for (const device of this.devices) {
      if (!device.searchParticipating) continue;
      if (device.romBit(this.searchIndex) !== bit) device.searchParticipating = false;
    }
    this.searchIndex++;
    if (this.searchIndex === ROM_BITS) {
      const survivors = this.devices.filter((device) => device.searchParticipating);
      if (survivors.length === 0) {
        this.mode = 'idle';
        throw new WireProtocolError('ROM search selected no device');
      }
      if (survivors.length > 1) {
        this.mode = 'idle';
        throw new WireProtocolError('ROM search left more than one device selected');
      }
      this.selected = survivors;
      survivors[0].selected = true;
      survivors[0].onSelect();
      this.mode = 'function-command';
    }
  }

  /** Read the bit currently driven by all search participants. */
  searchReadBit() {
    let bit = 1;
    for (const device of this.devices) {
      if (device.searchParticipating) bit &= device.romBit(this.searchIndex);
    }
    return bit;
  }

  /** Read the complement driven by all search participants. */
  searchReadComplement() {
    let bit = 1;
    for (const device of this.devices) {
      if (device.searchParticipating) bit &= device.romBit(this.searchIndex) ^ 1;
    }
    return bit;
  }

  /**
   * Perform the Dallas/Maxim ROM search. Returns every ROM on the bus in
   * ascending bit order (the order produced by the standard algorithm).
   *
   * @param {{alarmOnly?: boolean}} [opts]
   * @returns {OneWireRom[]}
   */
  searchRom(opts = {}) {
    const alarmOnly = opts.alarmOnly ?? false;
    const found = [];
    let lastDiscrepancy = 0;
    const rom = new Uint8Array(8);
    for (let guard = 0; guard <= this.devices.length; guard++) {
      if (!this.reset()) break;
      this.writeByte(alarmOnly ? ONEWIRE_ROM.ALARM_SEARCH : ONEWIRE_ROM.SEARCH_ROM);
      if (this.mode !== 'search') break;
      let lastZero = 0;
      let aborted = false;
      for (let index = 0; index < ROM_BITS; index++) {
        const bit = this.searchReadBit();
        const complement = this.searchReadComplement();
        let direction;
        if (bit === 1 && complement === 1) {
          aborted = true;
          break;
        } else if (bit === 0 && complement === 0) {
          if (index < lastDiscrepancy) {
            direction = (rom[index >> 3] >> (index & 7)) & 1;
          } else if (index === lastDiscrepancy) {
            direction = 1;
          } else {
            direction = 0;
          }
          // Remember the deepest zero branch on this pass so the next pass
          // backtracks there.
          if (direction === 0) lastZero = index;
        } else if (bit === 0) {
          direction = 0;
        } else {
          direction = 1;
        }
        if (direction) rom[index >> 3] |= 1 << (index & 7);
        else rom[index >> 3] &= ~(1 << (index & 7));
        this.searchDirection(direction);
      }
      if (aborted) break;
      found.push(new OneWireRom(rom));
      lastDiscrepancy = lastZero;
      if (lastDiscrepancy === 0) break;
    }
    return found;
  }

  /** @param {number} bit */
  collectFunctionCommandBit(bit) {
    this.commandValue |= bit << this.commandBits;
    this.commandBits++;
    if (this.commandBits === 8) {
      const command = this.commandValue;
      this.commandBits = 0;
      this.commandValue = 0;
      this.startFunction(command);
    }
  }

  /** @param {number} command */
  startFunction(command) {
    this.events.push({ type: 'function-command', command });
    if (this.selected.length === 0) {
      this.mode = 'idle';
      return;
    }
    let length = null;
    let direction = 'idle';
    if (this.selected.length === 1) {
      const result = this.selected[0].onCommand(command);
      if (typeof result === 'number') {
        length = result;
        direction = this.selected[0].functionDirection ?? 'write';
      } else {
        direction = result;
        length = this.selected[0].commandLength ?? null;
      }
    } else {
      // Broadcast: commands must be write-only/idempotent.
      for (const device of this.selected) {
        const result = device.onCommand(command);
        if (result === 'read') {
          throw new WireProtocolError(
            `broadcast 1-Wire command 0x${command.toString(16)} expects a read response`,
          );
        }
        if (typeof result === 'number') length = Math.max(length ?? 0, result);
      }
      direction = 'write';
    }
    this.functionIndex = 0;
    this.functionReadBuffer = [];
    if (direction === 'read') {
      this.functionLength = length ?? this.selected[0]?.commandLength ?? 0;
      this.mode = 'function-read';
    } else if (direction === 'write') {
      this.functionLength = length ?? this.selected[0]?.commandLength ?? 0;
      this.mode = 'function-write';
    } else {
      this.mode = 'function-idle';
    }
  }

  /**
   * Convenience: reset, select a device (MATCH ROM) and issue a function
   * command with optional write data.
   *
   * @param {Uint8Array|OneWireRom|string} rom
   * @param {number} command
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} [data]
   */
  writeFunction(rom, command, data = []) {
    const payload = toBytes(data);
    const bytes = this.resolveRom(rom);
    this.reset();
    this.writeByte(ONEWIRE_ROM.MATCH_ROM);
    for (const byte of bytes) this.writeByte(byte);
    this.writeByte(command);
    for (const byte of payload) this.writeByte(byte);
    return this;
  }

  /**
   * Resolve a ROM argument (bytes, `OneWireRom`, or `28-...` string) to bytes.
   * @param {Uint8Array|OneWireRom|string} rom
   * @returns {Uint8Array}
   */
  resolveRom(rom) {
    if (rom instanceof OneWireRom) return rom.bytes;
    if (typeof rom === 'string') {
      const device = this.devices.find((entry) => entry.rom.toString() === rom.toLowerCase());
      if (!device) throw new WireProtocolError(`no 1-Wire device with ROM ${rom}`);
      return device.rom.bytes;
    }
    const bytes = toBytes(rom);
    if (bytes.length !== 8) {
      throw new WireFormatError('1-Wire ROM must be 8 bytes', { field: 'rom' });
    }
    return bytes;
  }

  /**
   * Convenience: reset, select a device and read `length` function bytes.
   *
   * @param {Uint8Array|OneWireRom|string} rom
   * @param {number} command
   * @param {number} [length]
   * @returns {Uint8Array}
   */
  readFunction(rom, command, length) {
    const bytes = this.resolveRom(rom);
    this.reset();
    this.writeByte(ONEWIRE_ROM.MATCH_ROM);
    for (const byte of bytes) this.writeByte(byte);
    this.writeByte(command);
    const count = length ?? this.functionLength;
    const out = new Uint8Array(count);
    for (let i = 0; i < count; i++) out[i] = this.readByte();
    return out;
  }

  /** Reset and issue a broadcast SKIP ROM command (all devices). */
  skipRom() {
    this.reset();
    this.writeByte(ONEWIRE_ROM.SKIP_ROM);
    return this;
  }

  /** Reset and issue READ ROM; requires exactly one device. @returns {OneWireRom} */
  readRom() {
    this.reset();
    this.writeByte(ONEWIRE_ROM.READ_ROM);
    const bytes = new Uint8Array(8);
    for (let i = 0; i < 8; i++) bytes[i] = this.readByte();
    return new OneWireRom(bytes);
  }
}

/** @param {number[]} bits @returns {number} */
function bitsToByte(bits) {
  let value = 0;
  for (let i = 0; i < 8; i++) value |= (bits[i] & 1) << i;
  return value;
}

/** @param {number} byte @returns {number[]} least-significant bit first */
function byteToBits(byte) {
  const bits = new Array(8);
  for (let i = 0; i < 8; i++) bits[i] = (byte >> i) & 1;
  return bits;
}

/** DS18B20 command set. */
export const DS18B20_COMMAND = Object.freeze({
  CONVERT_T: 0x44,
  WRITE_SCRATCHPAD: 0x4e,
  READ_SCRATCHPAD: 0xbe,
  COPY_SCRATCHPAD: 0x48,
  RECALL_E2: 0xb8,
  READ_POWER_SUPPLY: 0xb4,
});

/**
 * DS18B20 temperature sensor.
 *
 * Temperature is stored as a signed 16-bit value in 1/16 °C units. The default
 * resolution is 12 bits; `setResolution(9..12)` changes the configuration
 * register and masks the undefined low bits.
 */
export class Ds18b20 extends OneWireDevice {
  /**
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]|OneWireRom} [rom]
   * @param {{temperatureC?: number, resolution?: number, th?: number, tl?: number,
   *   parasitic?: boolean}} [opts]
   */
  constructor(rom = buildOneWireRom(ONEWIRE_FAMILY.DS18B20, 0), opts = {}) {
    super(rom);
    if (this.family !== ONEWIRE_FAMILY.DS18B20) {
      throw new WireFormatError(
        `DS18B20 ROM family must be 0x28 (got 0x${this.family.toString(16)})`,
        { field: 'family' },
      );
    }
    this.temperatureC = opts.temperatureC ?? 25;
    this.resolution = opts.resolution ?? 12;
    this.th = Math.round((opts.th ?? 75) / 0.0625) & 0xff;
    this.tl = Math.round((opts.tl ?? -55) / 0.0625) & 0xff;
    this.parasitic = opts.parasitic ?? false;
    this.config = 0x1f;
    this.scratchpad = new Uint8Array(9);
    this.scratchpadValid = true;
    this.pending = [];
    this.commandLength = 0;
    this.functionDirection = 'idle';
    this.conversions = 0;
    this.setResolution(this.resolution);
    this.eeprom = { th: this.th, tl: this.tl, config: this.config };
    this.refreshScratchpad();
  }

  /** @param {number} bits */
  setResolution(bits) {
    if (!Number.isInteger(bits) || bits < 9 || bits > 12) {
      throw new RangeError(`DS18B20 resolution must be 9..12 bits (got ${bits})`);
    }
    this.resolution = bits;
    this.config = 0x1f | ((bits - 9) << 5);
    this.refreshScratchpad();
    return this;
  }

  get resolutionMask() {
    return 0xffff << (12 - this.resolution) & 0xffff;
  }

  get rawTemperature() {
    const raw = Math.round(this.temperatureC / 0.0625) & 0xffff;
    return raw & this.resolutionMask;
  }

  /** @returns {number} */
  get measuredTemperature() {
    return signed16(this.rawTemperature) * 0.0625;
  }

  /** @returns {boolean} */
  alarmActive() {
    const raw = signed16(this.rawTemperature);
    return raw > signed8(this.th) * 16 || raw < signed8(this.tl) * 16;
  }

  refreshScratchpad() {
    const raw = this.rawTemperature;
    this.scratchpad[0] = raw & 0xff;
    this.scratchpad[1] = (raw >> 8) & 0xff;
    this.scratchpad[2] = this.th;
    this.scratchpad[3] = this.tl;
    this.scratchpad[4] = this.config;
    this.scratchpad[5] = 0xff;
    this.scratchpad[6] = 0x0c;
    this.scratchpad[7] = 0x10;
    this.scratchpad[8] = crc8Maxim(this.scratchpad.subarray(0, 8));
  }

  /** @param {number} command @returns {'read'|'write'|'idle'} */
  onCommand(command) {
    this.pending = [];
    switch (command) {
      case DS18B20_COMMAND.CONVERT_T:
        this.conversions++;
        this.refreshScratchpad();
        this.functionDirection = 'idle';
        this.commandLength = 0;
        return 'idle';
      case DS18B20_COMMAND.WRITE_SCRATCHPAD:
        this.functionDirection = 'write';
        this.commandLength = 3;
        return 'write';
      case DS18B20_COMMAND.READ_SCRATCHPAD:
        this.refreshScratchpad();
        this.functionDirection = 'read';
        this.commandLength = 9;
        return 'read';
      case DS18B20_COMMAND.COPY_SCRATCHPAD:
        this.eeprom = { th: this.th, tl: this.tl, config: this.config };
        this.functionDirection = 'idle';
        this.commandLength = 0;
        return 'idle';
      case DS18B20_COMMAND.RECALL_E2:
        this.th = this.eeprom.th;
        this.tl = this.eeprom.tl;
        this.config = this.eeprom.config;
        this.resolution = ((this.config >> 5) & 0x03) + 9;
        this.refreshScratchpad();
        this.functionDirection = 'idle';
        this.commandLength = 0;
        return 'idle';
      case DS18B20_COMMAND.READ_POWER_SUPPLY:
        this.functionDirection = 'read';
        this.commandLength = 1;
        return 'read';
      default:
        throw new WireProtocolError(
          `unknown DS18B20 command 0x${command.toString(16)}`,
          { command },
        );
    }
  }

  /** @param {number} byte */
  writeByte(byte) {
    this.pending.push(byte & 0xff);
    if (this.pending.length === 3) {
      this.th = this.pending[0];
      this.tl = this.pending[1];
      this.config = this.pending[2];
      this.resolution = ((this.config >> 5) & 0x03) + 9;
      this.pending = [];
      this.refreshScratchpad();
    }
  }

  /** @returns {number} */
  readByte() {
    const index = this.readIndex ?? 0;
    this.readIndex = index + 1;
    if (this.functionDirection === 'read' && this.commandLength === 1) {
      // READ POWER SUPPLY drives a single bit; the byte form is 0xFF for
      // external power and 0x00 for parasitic power.
      return this.parasitic ? 0x00 : 0xff;
    }
    return this.scratchpad[index] ?? 0xff;
  }

  reset() {
    super.reset();
    this.readIndex = 0;
    this.pending = [];
    this.functionDirection = 'idle';
    this.commandLength = 0;
  }
}

/** @param {number} value @returns {number} */
function signed16(value) {
  return value & 0x8000 ? value - 0x10000 : value;
}

/** @param {number} value @returns {number} */
function signed8(value) {
  return value & 0x80 ? value - 0x100 : value;
}


