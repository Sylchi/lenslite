/**
 * SPI codecs and device models.
 *
 * The bus model is transaction-level: chip-select assertion, full-duplex word
 * transfer and deassertion. SPI has no addressing or ACK, so the protocol lives
 * entirely in the selected device's command state machine.
 *
 * Included models:
 *   - `SpiNorFlash`: JEDEC RDID, status/WREN/WRDI, READ/FAST_READ, page
 *     program, sector/block/chip erase and SFDP access.
 *   - `parseJedecId()` / `parseSfdp()`: JEDEC ID and SFDP header decoders.
 *
 * Electrical details (clock polarity/phase timing, hold/setup windows) are
 * described by `spiModeFlags()` but are not simulated cycle-by-cycle.
 */

import { concatBytes, toBytes } from '../stdlib/bytes.js';
import { WireFormatError, WireProtocolError, WireUnsupportedError } from '../errors.js';

export const SPI_MODE = Object.freeze({ MODE_0: 0, MODE_1: 1, MODE_2: 2, MODE_3: 3 });

/** SPI-NOR instruction set (subset). */
export const SPI_NOR_OP = Object.freeze({
  WRITE_STATUS: 0x01,
  PAGE_PROGRAM: 0x02,
  READ: 0x03,
  WRITE_DISABLE: 0x04,
  READ_STATUS: 0x05,
  WRITE_ENABLE: 0x06,
  FAST_READ: 0x0b,
  READ_ID: 0x4b,
  SECTOR_ERASE: 0x20,
  BLOCK_ERASE_32K: 0x52,
  BLOCK_ERASE_64K: 0xd8,
  CHIP_ERASE: 0xc7,
  READ_JEDEC_ID: 0x9f,
  READ_SFDP: 0x5a,
});

/**
 * Decode an SPI mode into clock polarity, clock phase and the edges used to
 * sample (capture) and shift data.
 *
 * @param {number} mode 0..3
 * @returns {{mode: number, cpol: 0|1, cpha: 0|1, sampleEdge: string, shiftEdge: string}}
 */
export function spiModeFlags(mode) {
  if (!Number.isInteger(mode) || mode < 0 || mode > 3) {
    throw new RangeError(`SPI mode must be 0..3 (got ${mode})`);
  }
  const cpol = (mode >> 1) & 1;
  const cpha = mode & 1;
  const sampleEdge = cpha === 0
    ? (cpol === 0 ? 'rising' : 'falling')
    : (cpol === 0 ? 'falling' : 'rising');
  const shiftEdge = sampleEdge === 'rising' ? 'falling' : 'rising';
  return { mode, cpol, cpha, sampleEdge, shiftEdge };
}

/** One device on an SPI bus. */
export class SpiDevice {
  /** @param {{name?: string}} [opts] */
  constructor(opts = {}) {
    this.name = opts.name ?? 'spi-device';
  }

  /**
   * Called when chip select changes (active low).
   * @param {boolean} _active
   * @param {Record<string, any>} _context
   */
  onSelect(_active, _context) {}

  /**
   * Transfer one byte, returning the byte the device drives on MISO.
   * @param {number} _tx
   * @param {Record<string, any>} _context
   * @returns {number}
   */
  transferByte(_tx, _context) {
    return 0xff;
  }

  /**
   * Transfer one word. Devices that only implement byte transfers accept 8-bit
   * words.
   *
   * @param {number} word
   * @param {Record<string, any>} context
   * @returns {number}
   */
  transferWord(word, context) {
    if ((context.wordBits ?? 8) !== 8) {
      throw new WireUnsupportedError(
        `${this.name} only implements 8-bit SPI words (got ${context.wordBits})`,
      );
    }
    return this.transferByte(word & 0xff, context);
  }
}

/** A transaction-level SPI bus with chip-select routing. */
export class SpiBus {
  /**
   * @param {{
   *   mode?: number,
   *   wordBits?: 8|16|32,
   *   clockHz?: number,
   *   onTransfer?: (event: Record<string, any>) => void,
   * }} [opts]
   */
  constructor(opts = {}) {
    this.mode = opts.mode ?? 0;
    this.wordBits = opts.wordBits ?? 8;
    this.clockHz = opts.clockHz ?? 1_000_000;
    spiModeFlags(this.mode);
    this.checkWordBits(this.wordBits);
    this.onTransfer = opts.onTransfer ?? null;
    /** @type {Map<number, SpiDevice>} */
    this.devices = new Map();
    this.selected = null;
  }

  /** @param {number} wordBits */
  checkWordBits(wordBits) {
    if (![8, 16, 32].includes(wordBits)) {
      throw new RangeError(`SPI word size must be 8, 16 or 32 bits (got ${wordBits})`);
    }
  }

  /**
   * @param {number} cs chip-select index (0 is the first device)
   * @param {SpiDevice} device
   */
  addDevice(cs, device) {
    if (this.devices.has(cs)) {
      throw new WireProtocolError(`SPI chip select ${cs} is already assigned`);
    }
    this.devices.set(cs, device);
    return device;
  }

  /** @param {number} cs */
  removeDevice(cs) {
    return this.devices.delete(cs);
  }

  /**
   * Assert or release a chip select.
   *
   * @param {number} cs
   * @param {boolean} active
   */
  select(cs, active) {
    const device = this.devices.get(cs);
    if (!device) throw new WireProtocolError(`no SPI device on chip select ${cs}`);
    if (active) this.selected = cs;
    else if (this.selected === cs) this.selected = null;
    device.onSelect(active, { bus: this, cs, mode: this.mode });
  }

  /**
   * Full-duplex transfer. `tx` is the MOSI byte stream; the return value is the
   * MISO stream of the same length. Chip select is asserted for the duration.
   *
   * @param {{
   *   cs: number,
   *   tx: Uint8Array|ArrayBuffer|ArrayBufferView|number[],
   *   mode?: number,
   *   wordBits?: 8|16|32,
   * }} request
   * @returns {{rx: Uint8Array, words: number[]}}
   */
  transfer(request) {
    const cs = request.cs;
    const device = this.devices.get(cs);
    if (!device) throw new WireProtocolError(`no SPI device on chip select ${cs}`);
    const mode = request.mode ?? this.mode;
    spiModeFlags(mode);
    const wordBits = request.wordBits ?? this.wordBits;
    this.checkWordBits(wordBits);
    const tx = toBytes(request.tx);
    const bytesPerWord = wordBits / 8;
    if (tx.length % bytesPerWord !== 0) {
      throw new WireFormatError(
        `${wordBits}-bit SPI transfer needs a multiple of ${bytesPerWord} bytes (got ${tx.length})`,
      );
    }

    const context = { bus: this, cs, mode, wordBits, device };
    device.onSelect(true, context);
    const rx = new Uint8Array(tx.length);
    const words = [];
    for (let offset = 0; offset < tx.length; offset += bytesPerWord) {
      let value = 0;
      for (let i = 0; i < bytesPerWord; i++) value = (value << 8) | tx[offset + i];
      const reply = device.transferWord(value, context);
      if (!Number.isInteger(reply) || reply < 0) {
        throw new WireProtocolError(`${device.name} returned an invalid SPI word ${reply}`);
      }
      const masked = reply & (wordBits === 32 ? 0xffffffff : ((1 << wordBits) - 1));
      words.push(masked >>> 0);
      for (let i = 0; i < bytesPerWord; i++) {
        rx[offset + i] = (masked >>> (8 * (bytesPerWord - 1 - i))) & 0xff;
      }
    }
    device.onSelect(false, context);
    this.onTransfer?.({ cs, mode, wordBits, tx, rx, words });
    return { rx, words };
  }

  /**
   * Convenience helper: transfer and return only the MISO bytes.
   * @param {number} cs
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} tx
   * @param {{mode?: number, wordBits?: 8|16|32}} [opts]
   * @returns {Uint8Array}
   */
  xfer(cs, tx, opts = {}) {
    return this.transfer({ cs, tx, ...opts }).rx;
  }
}

/**
 * Parse a three-byte JEDEC ID (manufacturer, memory type, capacity code).
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {{manufacturer: number, memoryType: number, capacity: number, capacityBytes: number, bytes: Uint8Array}}
 */
export function parseJedecId(input) {
  const bytes = toBytes(input);
  if (bytes.length < 3) {
    throw new WireFormatError('a JEDEC ID needs at least three bytes', { offset: 0 });
  }
  const capacity = bytes[2];
  return {
    manufacturer: bytes[0],
    memoryType: bytes[1],
    capacity,
    capacityBytes: capacity < 32 ? 2 ** capacity : 0,
    bytes: bytes.slice(0, 3),
  };
}

/**
 * Parse an SFDP header and its parameter tables.
 *
 * Layout (JESD216): 4-byte signature "SFDP", minor, major, number of parameter
 * headers, access protocol, then 8-byte parameter headers. Each parameter
 * header carries a 16-bit ID (LSB first, MSB in the last byte), revisions, a
 * length in DWORDs and a 24-bit little-endian table pointer.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {{
 *   major: number, minor: number, accessProtocol: number,
 *   parameterHeaders: Array<{id: number, major: number, minor: number,
 *     lengthDwords: number, pointer: number, table: Uint8Array}>,
 * }}
 */
export function parseSfdp(input) {
  const bytes = toBytes(input);
  if (bytes.length < 8) {
    throw new WireFormatError('SFDP blob is shorter than its 8-byte header', { offset: 0 });
  }
  const signature = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (signature !== 'SFDP') {
    throw new WireFormatError(`bad SFDP signature ${JSON.stringify(signature)}`, { offset: 0 });
  }
  const minor = bytes[4];
  const major = bytes[5];
  const count = bytes[6];
  const accessProtocol = bytes[7];
  if (count === 0) {
    throw new WireFormatError('SFDP declares zero parameter headers', { offset: 6 });
  }
  const headerEnd = 8 + count * 8;
  if (headerEnd > bytes.length) {
    throw new WireFormatError(
      `SFDP declares ${count} parameter headers but the blob ends at ${bytes.length}`,
      { offset: 8 },
    );
  }

  const parameterHeaders = [];
  for (let index = 0; index < count; index++) {
    const at = 8 + index * 8;
    const id = bytes[at] | (bytes[at + 7] << 8);
    const tableMinor = bytes[at + 1];
    const tableMajor = bytes[at + 2];
    const lengthDwords = bytes[at + 3];
    const pointer = bytes[at + 4] | (bytes[at + 5] << 8) | (bytes[at + 6] << 16);
    const length = lengthDwords * 4;
    if (pointer + length > bytes.length) {
      throw new WireFormatError(
        `SFDP table 0x${id.toString(16)} at ${pointer} with ${length} bytes exceeds the blob`,
        { offset: at + 4, field: 'parameter-pointer' },
      );
    }
    parameterHeaders.push({
      id,
      major: tableMajor,
      minor: tableMinor,
      lengthDwords,
      pointer,
      table: bytes.slice(pointer, pointer + length),
    });
  }
  return { major, minor, accessProtocol, parameterHeaders };
}

/**
 * Find a parameter table by its 16-bit SFDP ID (0x0001 is the basic flash
 * parameter table).
 *
 * @param {ReturnType<typeof parseSfdp>} sfdp
 * @param {number} id
 * @returns {Uint8Array|undefined}
 */
export function findSfdpTable(sfdp, id) {
  return sfdp.parameterHeaders.find((header) => header.id === id)?.table;
}

/**
 * SPI-NOR flash model with a command state machine.
 *
 * The model is word-size agnostic: it consumes one byte per clock as real
 * serial flash does. Program and erase require WREN; otherwise the operation is
 * ignored and `lastError` is set.
 */
export class SpiNorFlash extends SpiDevice {
  /**
   * @param {{
   *   size?: number,
   *   pageSize?: number,
   *   sectorSize?: number,
   *   jedecId?: Uint8Array|number[],
   *   sfdp?: Uint8Array|number[],
   *   name?: string,
   * }} [opts]
   */
  constructor(opts = {}) {
    super({ name: opts.name ?? 'spi-nor' });
    this.size = opts.size ?? 1 << 20;
    this.pageSize = opts.pageSize ?? 256;
    this.sectorSize = opts.sectorSize ?? 4096;
    if (!Number.isInteger(this.size) || this.size <= 0) {
      throw new RangeError(`flash size must be a positive integer (got ${this.size})`);
    }
    if (!Number.isInteger(this.pageSize) || this.pageSize <= 0) {
      throw new RangeError(`flash page size must be a positive integer (got ${this.pageSize})`);
    }
    if (!Number.isInteger(this.sectorSize) || this.sectorSize <= 0) {
      throw new RangeError(`flash sector size must be a positive integer (got ${this.sectorSize})`);
    }
    this.memory = new Uint8Array(this.size).fill(0xff);
    this.jedecId = toBytes(opts.jedecId ?? [0xef, 0x40, 0x18]).slice(0, 3);
    if (this.jedecId.length !== 3) {
      throw new WireFormatError('a JEDEC ID must be exactly three bytes', { field: 'jedecId' });
    }
    this.sfdp = opts.sfdp ? toBytes(opts.sfdp) : new Uint8Array(0);
    this.status = { writeInProgress: false, writeEnabled: false, blockProtect: 0 };
    this.resetState();
    this.lastError = null;
  }

  resetState() {
    this.phase = 'command';
    this.command = 0;
    this.address = 0;
    this.addressBytes = 0;
    this.dataBytes = 0;
    this.dummy = 0;
    /** @type {number[]} */
    this.txBuffer = [];
    this.txIndex = 0;
  }

  /** @param {boolean} active @param {Record<string, any>} _context */
  onSelect(active, _context) {
    if (!active) this.resetState();
  }

  /** @param {Uint8Array|number[]} bytes @param {number} [offset] */
  load(bytes, offset = 0) {
    const data = toBytes(bytes);
    if (offset < 0 || offset + data.length > this.size) {
      throw new RangeError(`flash load of ${data.length} bytes at ${offset} exceeds ${this.size}`);
    }
    this.memory.set(data, offset);
    return this;
  }

  /** @returns {Uint8Array} */
  dump() {
    return this.memory.slice();
  }

  /** @param {number} offset @param {number} length @returns {Uint8Array} */
  read(offset, length) {
    if (offset < 0 || length < 0 || offset + length > this.size) {
      throw new RangeError(`flash read [${offset}, ${offset + length}) exceeds ${this.size}`);
    }
    return this.memory.slice(offset, offset + length);
  }

  /** @param {number} offset @param {number} length */
  erase(offset, length) {
    if (offset < 0 || length < 0 || offset + length > this.size) {
      throw new RangeError(`flash erase [${offset}, ${offset + length}) exceeds ${this.size}`);
    }
    this.memory.fill(0xff, offset, offset + length);
    return this;
  }

  /** @param {number} byte @param {Record<string, any>} _context @returns {number} */
  transferByte(byte, _context) {
    switch (this.phase) {
      case 'command':
        return this.onCommand(byte);
      case 'address':
        this.address = ((this.address << 8) | byte) >>> 0;
        this.addressBytes++;
        if (this.addressBytes === 3) this.startDataPhase();
        return 0xff;
      case 'dummy':
        if (this.dummy > 0) this.dummy--;
        if (this.dummy === 0) this.phase = 'data';
        return 0xff;
      case 'data':
        return this.onData(byte);
      case 'jedec': {
        const reply = this.txBuffer[this.txIndex] ?? 0xff;
        this.txIndex++;
        return reply;
      }
      case 'status':
        return this.statusByte();
      case 'write-status':
        this.status.blockProtect = (byte >> 2) & 0x07;
        return 0xff;
      case 'idle':
        return 0xff;
      default:
        throw new WireProtocolError(`flash entered unknown phase ${this.phase}`);
    }
  }

  /** @param {number} command @returns {number} */
  onCommand(command) {
    this.command = command;
    this.address = 0;
    this.addressBytes = 0;
    this.lastError = null;
    switch (command) {
      case SPI_NOR_OP.READ_JEDEC_ID:
        this.phase = 'jedec';
        this.txBuffer = [...this.jedecId];
        this.txIndex = 0;
        return 0xff;
      case SPI_NOR_OP.READ_STATUS:
        this.phase = 'status';
        return this.statusByte();
      case SPI_NOR_OP.WRITE_STATUS:
        this.phase = 'write-status';
        return 0xff;
      case SPI_NOR_OP.WRITE_ENABLE:
        this.status.writeEnabled = true;
        this.phase = 'idle';
        return 0xff;
      case SPI_NOR_OP.WRITE_DISABLE:
        this.status.writeEnabled = false;
        this.phase = 'idle';
        return 0xff;
      case SPI_NOR_OP.READ:
        this.phase = 'address';
        this.dummy = 0;
        return 0xff;
      case SPI_NOR_OP.FAST_READ:
        this.phase = 'address';
        this.dummy = 1;
        return 0xff;
      case SPI_NOR_OP.READ_SFDP:
        this.phase = 'address';
        this.dummy = 1;
        return 0xff;
      case SPI_NOR_OP.PAGE_PROGRAM:
        this.phase = 'address';
        return 0xff;
      case SPI_NOR_OP.SECTOR_ERASE:
      case SPI_NOR_OP.BLOCK_ERASE_32K:
      case SPI_NOR_OP.BLOCK_ERASE_64K:
        this.phase = 'address';
        return 0xff;
      case SPI_NOR_OP.CHIP_ERASE:
        if (!this.status.writeEnabled) {
          this.lastError = 'write-protected';
          this.phase = 'idle';
          return 0xff;
        }
        this.memory.fill(0xff);
        this.status.writeEnabled = false;
        this.phase = 'idle';
        return 0xff;
      default:
        this.lastError = `unknown command 0x${command.toString(16)}`;
        this.phase = 'idle';
        return 0xff;
    }
  }

  /** @returns {number} */
  statusByte() {
    return (this.status.writeInProgress ? 0x01 : 0x00) |
      (this.status.writeEnabled ? 0x02 : 0x00) |
      ((this.status.blockProtect & 0x07) << 2);
  }

  /** Enter the data (or dummy) phase once the third address byte is clocked. */
  startDataPhase() {
    switch (this.command) {
      case SPI_NOR_OP.READ:
        this.phase = 'data';
        return;
      case SPI_NOR_OP.FAST_READ:
      case SPI_NOR_OP.READ_SFDP:
        this.phase = this.dummy > 0 ? 'dummy' : 'data';
        return;
      case SPI_NOR_OP.PAGE_PROGRAM:
        if (!this.status.writeEnabled) {
          this.lastError = 'write-protected';
          this.phase = 'idle';
          return;
        }
        // WEL self-clears when the program operation starts.
        this.status.writeEnabled = false;
        this.phase = 'data';
        return;
      case SPI_NOR_OP.SECTOR_ERASE:
        this.eraseCommand(this.sectorSize);
        return;
      case SPI_NOR_OP.BLOCK_ERASE_32K:
        this.eraseCommand(32 * 1024);
        return;
      case SPI_NOR_OP.BLOCK_ERASE_64K:
        this.eraseCommand(64 * 1024);
        return;
      default:
        this.phase = 'idle';
    }
  }

  /** @param {number} size @returns {number} */
  eraseCommand(size) {
    if (!this.status.writeEnabled) {
      this.lastError = 'write-protected';
      this.phase = 'idle';
      return 0xff;
    }
    const start = this.address - (this.address % size);
    this.memory.fill(0xff, start, Math.min(start + size, this.size));
    this.status.writeEnabled = false;
    this.phase = 'idle';
    return 0xff;
  }

  /** @param {number} tx @returns {number} */
  onData(tx) {
    let reply = 0xff;
    if (this.command === SPI_NOR_OP.READ) {
      reply = this.memory[this.address % this.size];
      this.address = (this.address + 1) % this.size;
    } else if (this.command === SPI_NOR_OP.FAST_READ) {
      reply = this.memory[this.address % this.size];
      this.address = (this.address + 1) % this.size;
    } else if (this.command === SPI_NOR_OP.READ_SFDP) {
      reply = this.address < this.sfdp.length ? this.sfdp[this.address] : 0xff;
      this.address++;
    } else if (this.command === SPI_NOR_OP.PAGE_PROGRAM) {
      const pageStart = this.address - (this.address % this.pageSize);
      this.memory[this.address % this.size] = tx & 0xff;
      this.address = pageStart + ((this.address - pageStart + 1) % this.pageSize);
    } else if (this.command === SPI_NOR_OP.WRITE_STATUS) {
      this.status.blockProtect = (tx >> 2) & 0x07;
    }
    return reply;
  }
}

/**
 * Smaller 25-series SPI EEPROM model (READ 0x03, WRITE 0x02, WRDI 0x04,
 * WREN 0x06, RDSR 0x05, WRSR 0x01).
 */
export class SpiEeprom25xx extends SpiNorFlash {
  /** @param {{size?: number, pageSize?: number, name?: string}} [opts] */
  constructor(opts = {}) {
    super({
      size: opts.size ?? 512,
      pageSize: opts.pageSize ?? 16,
      sectorSize: opts.size ?? 512,
      jedecId: [0x00, 0x00, 0x00],
      name: opts.name ?? '25xx',
    });
  }
}
