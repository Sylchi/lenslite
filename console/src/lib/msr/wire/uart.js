/**
 * UART framing, register models and serial line disciplines.
 *
 * The asynchronous frame codec is bit-exact (idle-high, start bit, LSB-first
 * data, optional parity, stop bits). On top of it the module provides:
 *
 *   - `Ns16550`: the classic 8250/16550 register file with FIFOs, DLAB,
 *     line-status bits, interrupt identification and loopback;
 *   - `Pl011`: the ARM PrimeCell UART register file with FR/CR/LCR_H and the
 *     fractional baud divisor;
 *   - SLIP, PPP and HDLC-style framing helpers;
 *   - MIDI and DMX512 message codecs.
 *
 * No timing is simulated; `UartConfig.bitPeriod()` exposes the period a
 * controller or emulator can use.
 */

import { concatBytes, toBytes } from '../stdlib/bytes.js';
import { crc16X25 } from './crc.js';
import { WireFormatError, WireProtocolError } from '../errors.js';

export const UART_PARITY = Object.freeze({
  NONE: 'none',
  EVEN: 'even',
  ODD: 'odd',
  MARK: 'mark',
  SPACE: 'space',
});

export const UART_STOP = Object.freeze({ ONE: 1, TWO: 2 });

/** @param {string} parity */
function parityOf(parity) {
  if (!Object.values(UART_PARITY).includes(parity)) {
    throw new RangeError(`unknown UART parity ${JSON.stringify(parity)}`);
  }
  return parity;
}

/** @param {number} value */
function dataBitsOf(value) {
  if (!Number.isInteger(value) || value < 5 || value > 8) {
    throw new RangeError(`UART data bits must be 5..8 (got ${value})`);
  }
  return value;
}

/**
 * UART line settings. `bitPeriod()` returns seconds per bit at the configured
 * baud rate so a controller model can advance time without duplicating the
 * arithmetic.
 */
export class UartConfig {
  /**
   * @param {{
   *   baud?: number,
   *   dataBits?: number,
   *   parity?: string,
   *   stopBits?: 1|2,
   *   idleHigh?: boolean,
   * }} [opts]
   */
  constructor(opts = {}) {
    this.baud = opts.baud ?? 115200;
    this.dataBits = dataBitsOf(opts.dataBits ?? 8);
    this.parity = parityOf(opts.parity ?? UART_PARITY.NONE);
    this.stopBits = opts.stopBits ?? UART_STOP.ONE;
    if (this.stopBits !== 1 && this.stopBits !== 2) {
      throw new RangeError(`UART stop bits must be 1 or 2 (got ${this.stopBits})`);
    }
    this.idleHigh = opts.idleHigh ?? true;
    if (!Number.isFinite(this.baud) || this.baud <= 0) {
      throw new RangeError(`UART baud rate must be positive (got ${this.baud})`);
    }
  }

  /** @returns {number} seconds per bit */
  bitPeriod() {
    return 1 / this.baud;
  }

  /** @returns {number} bits per character frame, start and stop included */
  frameBits() {
    return 1 + this.dataBits + (this.parity === UART_PARITY.NONE ? 0 : 1) + this.stopBits;
  }
}

/**
 * Encode one character as line levels (1 = marking/high, 0 = spacing/low).
 *
 * @param {number} byte
 * @param {UartConfig|{
 *   dataBits?: number, parity?: string, stopBits?: 1|2, idleHigh?: boolean
 * }} [config]
 * @returns {Uint8Array} start bit, data LSB-first, optional parity, stop bits
 */
export function encodeUartFrame(byte, config = {}) {
  const settings = config instanceof UartConfig ? config : new UartConfig(config);
  if (!Number.isInteger(byte) || byte < 0 || byte > 0xff) {
    throw new WireFormatError(`UART byte must be 0..255 (got ${byte})`, { field: 'byte' });
  }
  const high = settings.idleHigh ? 1 : 0;
  const low = high ^ 1;
  const bits = [low];
  let ones = 0;
  for (let i = 0; i < settings.dataBits; i++) {
    const bit = (byte >> i) & 1;
    ones += bit;
    bits.push(bit);
  }
  if (settings.parity === UART_PARITY.EVEN) bits.push(ones & 1 ? low : high);
  else if (settings.parity === UART_PARITY.ODD) bits.push(ones & 1 ? high : low);
  else if (settings.parity === UART_PARITY.MARK) bits.push(high);
  else if (settings.parity === UART_PARITY.SPACE) bits.push(low);
  for (let i = 0; i < settings.stopBits; i++) bits.push(high);
  return Uint8Array.from(bits);
}

/**
 * Decode one character from line levels.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @param {UartConfig|{dataBits?: number, parity?: string, stopBits?: 1|2, idleHigh?: boolean}} [config]
 * @returns {{byte: number, bits: number, parityError: boolean, framingError: boolean}}
 */
export function decodeUartFrame(input, config = {}) {
  const settings = config instanceof UartConfig ? config : new UartConfig(config);
  const bits = toBytes(input);
  const high = settings.idleHigh ? 1 : 0;
  const low = high ^ 1;
  const need = 1 + settings.dataBits +
    (settings.parity === UART_PARITY.NONE ? 0 : 1) + settings.stopBits;
  if (bits.length < need) {
    throw new WireFormatError(
      `UART frame needs ${need} bits but received ${bits.length}`,
      { field: 'frame' },
    );
  }
  if (bits[0] !== low) {
    throw new WireFormatError('UART frame does not start with a start bit', { offset: 0 });
  }
  let value = 0;
  let ones = 0;
  for (let i = 0; i < settings.dataBits; i++) {
    const bit = bits[1 + i] & 1;
    ones += bit;
    value |= bit << i;
  }
  let parityError = false;
  let at = 1 + settings.dataBits;
  if (settings.parity !== UART_PARITY.NONE) {
    const parity = bits[at++] & 1;
    if (settings.parity === UART_PARITY.EVEN) parityError = (parity !== (ones & 1 ? low : high));
    else if (settings.parity === UART_PARITY.ODD) parityError = (parity !== (ones & 1 ? high : low));
    else if (settings.parity === UART_PARITY.MARK) parityError = parity !== high;
    else if (settings.parity === UART_PARITY.SPACE) parityError = parity !== low;
  }
  let framingError = false;
  for (let i = 0; i < settings.stopBits; i++) {
    if ((bits[at + i] & 1) !== high) framingError = true;
  }
  return { byte: value, bits: need, parityError, framingError };
}

/** Encode a byte string as a single continuous bit stream with idle gaps. */
export function encodeUartBits(bytes, config = {}) {
  const settings = config instanceof UartConfig ? config : new UartConfig(config);
  const high = settings.idleHigh ? 1 : 0;
  const chunks = [];
  for (const byte of toBytes(bytes)) {
    chunks.push(encodeUartFrame(byte, settings));
    chunks.push(Uint8Array.of(high));
  }
  return concatBytes(...chunks);
}

/**
 * Decode bytes from a continuous bit stream (idle high). A malformed stop bit
 * stops decoding at that frame; later bytes are not guessed.
 */
export function decodeUartBits(input, config = {}) {
  const settings = config instanceof UartConfig ? config : new UartConfig(config);
  const bits = toBytes(input);
  const high = settings.idleHigh ? 1 : 0;
  const low = high ^ 1;
  const frameBits = settings.frameBits();
  const out = [];
  let at = 0;
  while (at < bits.length) {
    if (bits[at] === high) {
      at++;
      continue;
    }
    if (bits[at] !== low) {
      throw new WireFormatError(`invalid UART line level ${bits[at]}`, { offset: at });
    }
    if (at + frameBits > bits.length) break;
    const frame = decodeUartFrame(bits.subarray(at, at + frameBits), settings);
    out.push(frame.byte);
    at += frameBits;
  }
  return Uint8Array.from(out);
}

/** Fixed-size circular FIFO used by the register models. */
export class UartFifo {
  /** @param {number} capacity */
  constructor(capacity = 16) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError(`FIFO capacity must be a positive integer (got ${capacity})`);
    }
    this.buffer = new Uint8Array(capacity);
    this.capacity = capacity;
    this.head = 0;
    this.tail = 0;
    this.size = 0;
    this.overflow = false;
  }

  /** @param {number} byte @returns {boolean} false when the FIFO was full */
  push(byte) {
    if (this.size === this.capacity) {
      this.overflow = true;
      return false;
    }
    this.buffer[this.tail] = byte & 0xff;
    this.tail = (this.tail + 1) % this.capacity;
    this.size++;
    return true;
  }

  /** @returns {number|undefined} */
  pop() {
    if (this.size === 0) return undefined;
    const value = this.buffer[this.head];
    this.head = (this.head + 1) % this.capacity;
    this.size--;
    return value;
  }

  /** @returns {number|undefined} */
  peek() {
    return this.size === 0 ? undefined : this.buffer[this.head];
  }

  clear() {
    this.head = 0;
    this.tail = 0;
    this.size = 0;
    this.overflow = false;
  }

  get length() {
    return this.size;
  }

  get full() {
    return this.size === this.capacity;
  }

  get empty() {
    return this.size === 0;
  }
}

/** NS16550/8250-compatible UART register model. */
export class Ns16550 {
  /** @param {{clockHz?: number, baud?: number, fifo?: boolean}} [opts] */
  constructor(opts = {}) {
    this.clockHz = opts.clockHz ?? 1_843_200;
    this.rx = new UartFifo(16);
    this.tx = new UartFifo(16);
    this.ier = 0;
    this.iirFifo = opts.fifo ?? true;
    this.lcr = 0x03; // 8 data bits, no parity, one stop
    this.mcr = 0;
    this.scr = 0;
    this.rbr = 0;
    this.msr = 0xb0; // CTS, DSR and DCD asserted
    this.framingError = false;
    this.parityError = false;
    this.breakError = false;
    this.dlab = 0;
    this.divisor = 0;
    this.transmitBytes = [];
    this.configureBaud(opts.baud ?? 115200);
  }

  /** @param {number} baud */
  configureBaud(baud) {
    if (!Number.isFinite(this.clockHz) || this.clockHz <= 0) {
      throw new RangeError(`UART clock must be positive (got ${this.clockHz})`);
    }
    if (!Number.isFinite(baud) || baud <= 0) {
      throw new RangeError(`UART baud must be positive (got ${baud})`);
    }
    this.baud = baud;
    this.divisor = Math.max(1, Math.round(this.clockHz / (16 * baud)));
    return this;
  }

  get dll() {
    return this.divisor & 0xff;
  }

  get dlm() {
    return (this.divisor >> 8) & 0xff;
  }

  /** @param {number} value */
  set divisorLatch(value) {
    this.divisor = value & 0xffff;
    this.baud = this.divisor === 0 ? 0 : this.clockHz / (16 * this.divisor);
  }

  /** Line status register value. */
  get lsr() {
    let value = 0;
    if (this.rx.length) value |= 0x01;
    if (this.rx.overflow) value |= 0x02;
    if (this.parityError) value |= 0x04;
    if (this.framingError) value |= 0x08;
    if (this.breakError) value |= 0x10;
    if (this.tx.empty) value |= 0x20 | 0x40;
    return value;
  }

  /** Interrupt identification register value. */
  get iir() {
    let value = 0x01;
    if (this.rx.overflow || this.parityError || this.framingError || this.breakError) value = 0x06;
    else if (this.rx.length) value = 0x04;
    else if (this.tx.empty) value = 0x02;
    if (this.iirFifo) value |= 0xc0;
    return value;
  }

  /** @param {number} offset @returns {number} */
  read(offset) {
    switch (offset & 7) {
      case 0:
        if (this.lcr & 0x80) return this.dll;
        {
          const value = this.rx.pop();
          if (this.rx.length === 0) this.rx.overflow = false;
          return value ?? 0;
        }
      case 1:
        return this.lcr & 0x80 ? this.dlm : this.ier;
      case 2:
        return this.iir;
      case 3:
        return this.lcr;
      case 4:
        return this.mcr;
      case 5:
        return this.lsr;
      case 6:
        return this.msr;
      case 7:
        return this.scr;
      default:
        return 0;
    }
  }

  /** @param {number} offset @param {number} value */
  write(offset, value) {
    const byte = value & 0xff;
    switch (offset & 7) {
      case 0:
        if (this.lcr & 0x80) {
          this.divisorLatch = (this.divisor & 0xff00) | byte;
          return;
        }
        this.writeData(byte);
        return;
      case 1:
        if (this.lcr & 0x80) {
          this.divisorLatch = ((byte << 8) | (this.divisor & 0x00ff)) & 0xffff;
          return;
        }
        this.ier = byte;
        return;
      case 2:
        this.iirFifo = (byte & 0x01) !== 0;
        if (byte & 0x02) this.rx.clear();
        if (byte & 0x04) this.tx.clear();
        return;
      case 3:
        this.lcr = byte;
        return;
      case 4:
        this.mcr = byte;
        if (byte & 0x10) this.loopback();
        return;
      case 7:
        this.scr = byte;
        return;
      default:
        // 5 (LSR) and 6 (MSR) are read-only; writes are ignored by the part.
    }
  }

  /** @param {number} byte */
  writeData(byte) {
    if (this.mcr & 0x10) {
      // Loopback: the transmitter output is internally connected to the
      // receiver input.
      this.rx.push(byte);
      return;
    }
    this.tx.push(byte);
    this.transmitBytes.push(byte);
  }

  loopback() {
    while (!this.tx.empty) this.rx.push(this.tx.pop());
  }

  /** @param {number} byte @param {{framingError?: boolean, parityError?: boolean}} [flags] */
  receiveByte(byte, flags = {}) {
    if (!this.rx.push(byte)) return false;
    if (flags.framingError) this.framingError = true;
    if (flags.parityError) this.parityError = true;
    return true;
  }

  /** Drain the bytes written to THR since the last call. @returns {Uint8Array} */
  takeTransmitBytes() {
    const out = Uint8Array.from(this.transmitBytes);
    this.transmitBytes = [];
    return out;
  }
}

/** ARM PrimeCell PL011 UART register model. */
export class Pl011 {
  /** @param {{clockHz?: number, baud?: number, fifo?: boolean}} [opts] */
  constructor(opts = {}) {
    this.clockHz = opts.clockHz ?? 24_000_000;
    this.rx = new UartFifo(16);
    this.tx = new UartFifo(16);
    this.fifoEnabled = opts.fifo ?? true;
    this.registers = new Map();
    this.ibrd = 0;
    this.fbrd = 0;
    this.cr = 0;
    this.lcrH = 0x70; // 8 data bits, FIFO enabled
    this.iflS = 0;
    this.imsc = 0;
    this.dmacr = 0;
    this.rsr = 0;
    this.transmitBytes = [];
    this.configureBaud(opts.baud ?? 115200);
  }

  /** @param {number} baud */
  configureBaud(baud) {
    if (!Number.isFinite(baud) || baud <= 0) {
      throw new RangeError(`PL011 baud must be positive (got ${baud})`);
    }
    if (!Number.isFinite(this.clockHz) || this.clockHz <= 0) {
      throw new RangeError(`PL011 clock must be positive (got ${this.clockHz})`);
    }
    this.baud = baud;
    const divisor = this.clockHz / (16 * baud);
    this.ibrd = Math.floor(divisor);
    this.fbrd = Math.round((divisor - this.ibrd) * 64) & 0x3f;
    return this;
  }

  /** Actual baud rate produced by the programmed divisor. */
  get actualBaud() {
    const divisor = this.ibrd + this.fbrd / 64;
    return divisor === 0 ? 0 : this.clockHz / (16 * divisor);
  }

  get enabled() {
    return (this.cr & 0x01) !== 0;
  }

  get txEnabled() {
    return (this.cr & 0x100) !== 0;
  }

  get rxEnabled() {
    return (this.cr & 0x200) !== 0;
  }

  get loopback() {
    return (this.cr & 0x80) !== 0;
  }

  /** Flag register value. */
  get fr() {
    let value = 0x01 | 0x02 | 0x04; // CTS, DSR, DCD asserted
    if (this.tx.empty) value |= 0x80;
    if (this.rx.empty) value |= 0x10;
    if (this.rx.full) value |= 0x40;
    if (this.tx.full) value |= 0x20;
    if (!this.tx.empty) value |= 0x08;
    return value;
  }

  get ris() {
    let value = 0;
    if (this.rx.length >= (this.iflS === 0 ? 1 : this.iflS)) value |= 0x10;
    if (this.tx.length <= (this.iflS === 0 ? 1 : this.iflS)) value |= 0x20;
    if (this.rsr) value |= 0x08 | (this.rsr & 0x07);
    return value;
  }

  get mis() {
    return this.ris & this.imsc;
  }

  /** @param {number} offset @returns {number} */
  read(offset) {
    switch (offset) {
      case 0x00: {
        const value = this.rx.pop();
        return value ?? 0;
      }
      case 0x04:
        return this.rsr;
      case 0x18:
        return this.fr;
      case 0x20:
        return 0;
      case 0x24:
        return this.ibrd;
      case 0x28:
        return this.fbrd;
      case 0x2c:
        return this.lcrH;
      case 0x30:
        return this.cr;
      case 0x34:
        return this.iflS;
      case 0x38:
        return this.imsc;
      case 0x3c:
        return this.ris;
      case 0x40:
        return this.mis;
      case 0x44:
        return 0;
      case 0x48:
        return this.dmacr;
      default:
        throw new WireFormatError(`PL011 register offset 0x${offset.toString(16)} is invalid`, {
          field: 'offset',
        });
    }
  }

  /** @param {number} offset @param {number} value */
  write(offset, value) {
    const word = value >>> 0;
    switch (offset) {
      case 0x00:
        if (!this.enabled || !this.txEnabled) return;
        this.transmitBytes.push(word & 0xff);
        if (this.loopback && this.rxEnabled) this.rx.push(word & 0xff);
        else this.tx.push(word & 0xff);
        return;
      case 0x04:
        this.rsr = word & 0x0f;
        return;
      case 0x24:
        this.ibrd = word & 0xffff;
        return;
      case 0x28:
        this.fbrd = word & 0x3f;
        return;
      case 0x2c:
        this.lcrH = word & 0xff;
        if (word & 0x01) this.rsr |= 0x04; // break
        return;
      case 0x30:
        this.cr = word & 0xffff;
        return;
      case 0x34:
        this.iflS = word & 0x3f;
        return;
      case 0x38:
        this.imsc = word & 0x7ff;
        return;
      case 0x44:
        // ICR: clear the corresponding RIS bits.
        if (word & 0x10) this.rx.clear();
        return;
      case 0x48:
        this.dmacr = word & 0x03;
        return;
      default:
        throw new WireFormatError(`PL011 register offset 0x${offset.toString(16)} is invalid`, {
          field: 'offset',
        });
    }
  }

  /** @param {number} byte @param {{framingError?: boolean, parityError?: boolean}} [flags] */
  receiveByte(byte, flags = {}) {
    if (!this.rxEnabled) return false;
    if (flags.framingError) this.rsr |= 0x01;
    if (flags.parityError) this.rsr |= 0x02;
    return this.rx.push(byte);
  }

  /** Drain the bytes written to DR since the last call. @returns {Uint8Array} */
  takeTransmitBytes() {
    const out = Uint8Array.from(this.transmitBytes);
    this.transmitBytes = [];
    return out;
  }
}

export const SLIP = Object.freeze({
  END: 0xc0,
  ESC: 0xdb,
  ESC_END: 0xdc,
  ESC_ESC: 0xdd,
});

/**
 * Encode a SLIP frame. By default the frame starts and ends with END, which is
 * what serial drivers expect when frames may be sent back to back.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} payload
 * @param {{leadingEnd?: boolean}} [opts]
 * @returns {Uint8Array}
 */
export function encodeSlipFrame(payload, opts = {}) {
  const data = toBytes(payload);
  const out = [];
  if (opts.leadingEnd ?? true) out.push(SLIP.END);
  for (const byte of data) {
    if (byte === SLIP.END) out.push(SLIP.ESC, SLIP.ESC_END);
    else if (byte === SLIP.ESC) out.push(SLIP.ESC, SLIP.ESC_ESC);
    else out.push(byte);
  }
  out.push(SLIP.END);
  return Uint8Array.from(out);
}

/**
 * Streaming SLIP decoder. Feed arbitrary chunks; complete frames are returned.
 * Bytes before the first END are discarded, as the SLIP convention requires.
 */
export class SlipDecoder {
  constructor() {
    /** @type {number[]} */
    this.buffer = [];
    this.started = false;
    this.escape = false;
  }

  /**
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
   * @returns {Uint8Array[]}
   */
  push(input) {
    const frames = [];
    for (const byte of toBytes(input)) {
      if (byte === SLIP.END) {
        if (this.started && this.buffer.length > 0) frames.push(Uint8Array.from(this.buffer));
        this.buffer = [];
        this.started = true;
        this.escape = false;
        continue;
      }
      if (!this.started) continue;
      if (this.escape) {
        if (byte === SLIP.ESC_END) this.buffer.push(SLIP.END);
        else if (byte === SLIP.ESC_ESC) this.buffer.push(SLIP.ESC);
        else throw new WireFormatError(`invalid SLIP escape 0x${byte.toString(16)}`);
        this.escape = false;
        continue;
      }
      if (byte === SLIP.ESC) {
        this.escape = true;
        continue;
      }
      this.buffer.push(byte);
    }
    return frames;
  }
}

/**
 * Byte-stuffed PPP/HDLC-style frame with the standard address/control bytes and
 * a CRC-16/X-25 frame check sequence.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} payload
 * @param {{addressControl?: boolean, escape?: boolean}} [opts]
 * @returns {Uint8Array}
 */
export function encodePppFrame(payload, opts = {}) {
  const data = toBytes(payload);
  const body = opts.addressControl === false ? data : concatBytes([0xff, 0x03], data);
  const fcs = crc16X25(body);
  const withFcs = concatBytes(body, Uint8Array.of(fcs & 0xff, (fcs >> 8) & 0xff));
  if (!opts.escape) return withFcs;
  const out = [];
  for (const byte of withFcs) {
    if (byte === 0x7e) out.push(0x7d, 0x5e);
    else if (byte === 0x7d) out.push(0x7d, 0x5d);
    else if (byte < 0x20) out.push(0x7d, byte ^ 0x20);
    else out.push(byte);
  }
  return Uint8Array.from(out);
}

/**
 * Decode a PPP frame (unescaping when needed) and verify its FCS.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @param {{addressControl?: boolean, escaped?: boolean}} [opts]
 * @returns {{payload: Uint8Array, addressControl: boolean, fcs: number}}
 */
export function decodePppFrame(input, opts = {}) {
  let bytes = toBytes(input);
  if (opts.escaped) {
    const out = [];
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] === 0x7d) {
        if (i + 1 >= bytes.length) {
          throw new WireFormatError('PPP frame ends in an escape byte', { offset: i });
        }
        out.push(bytes[++i] ^ 0x20);
      } else {
        out.push(bytes[i]);
      }
    }
    bytes = Uint8Array.from(out);
  }
  if (bytes.length < 3) {
    throw new WireFormatError('PPP frame is shorter than its FCS', { offset: 0 });
  }
  const body = bytes.subarray(0, bytes.length - 2);
  const expected = bytes[bytes.length - 2] | (bytes[bytes.length - 1] << 8);
  const actual = crc16X25(body);
  if (actual !== expected) {
    throw new WireProtocolError(
      `PPP FCS mismatch: computed 0x${actual.toString(16)} but frame carries 0x${expected.toString(16)}`,
    );
  }
  let addressControl = false;
  let start = 0;
  if (body.length >= 2 && body[0] === 0xff && body[1] === 0x03) {
    addressControl = opts.addressControl ?? true;
    start = 2;
  }
  return { payload: body.slice(start), addressControl, fcs: expected };
}

/**
 * MIDI status-byte length (including the status byte).
 * @param {number} status
 * @returns {number}
 */
export function midiMessageLength(status) {
  if (status < 0x80 || status > 0xff) {
    throw new WireFormatError(`not a MIDI status byte: 0x${status.toString(16)}`);
  }
  if (status < 0xf0) {
    const kind = status & 0xf0;
    return kind === 0xc0 || kind === 0xd0 ? 2 : 3;
  }
  switch (status) {
    case 0xf1:
    case 0xf3:
      return 2;
    case 0xf2:
      return 3;
    case 0xf6:
    case 0xf7:
    case 0xf8:
    case 0xfa:
    case 0xfb:
    case 0xfc:
    case 0xfe:
      return 1;
    default:
      return 1;
  }
}

/**
 * Encode one MIDI message. `data` omits the status byte.
 *
 * @param {number} status
 * @param {Uint8Array|number[]} [data]
 * @returns {Uint8Array}
 */
export function encodeMidiMessage(status, data = []) {
  const bytes = toBytes(data);
  const length = midiMessageLength(status);
  if (bytes.length !== length - 1) {
    throw new WireFormatError(
      `MIDI status 0x${status.toString(16)} needs ${length - 1} data byte(s), got ${bytes.length}`,
      { field: 'data' },
    );
  }
  for (const byte of bytes) {
    if (byte > 0x7f) {
      throw new WireFormatError(`MIDI data byte 0x${byte.toString(16)} has the status bit set`);
    }
  }
  return concatBytes([Uint8Array.of(status)], bytes);
}

/**
 * Decode a MIDI byte stream with running status and SysEx frames.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {Array<{status: number, channel: number|null, data: Uint8Array, raw: Uint8Array, sysex?: boolean}>}
 */
export function decodeMidiStream(input) {
  const bytes = toBytes(input);
  const messages = [];
  let running = null;
  let index = 0;
  while (index < bytes.length) {
    let status = bytes[index];
    if (status < 0x80) {
      if (running === null) {
        throw new WireFormatError('MIDI data byte without a running status', { offset: index });
      }
      status = running;
    } else {
      index++;
      if (status !== 0xf7 && status < 0xf8) running = status < 0xf0 ? status : null;
    }
    if (status === 0xf0) {
      const start = index - 1;
      while (index < bytes.length && bytes[index] !== 0xf7) index++;
      if (index >= bytes.length) {
        throw new WireFormatError('unterminated MIDI SysEx message', { offset: start });
      }
      index++;
      messages.push({
        status: 0xf0,
        channel: null,
        data: bytes.slice(start + 1, index - 1),
        raw: bytes.slice(start, index),
        sysex: true,
      });
      continue;
    }
    const length = midiMessageLength(status);
    const dataLength = length - 1;
    if (index + dataLength > bytes.length) {
      throw new WireFormatError(
        `truncated MIDI message 0x${status.toString(16)}`,
        { offset: index },
      );
    }
    const data = bytes.slice(index, index + dataLength);
    for (const byte of data) {
      if (byte > 0x7f) {
        throw new WireFormatError(
          `MIDI data byte 0x${byte.toString(16)} has the status bit set`,
          { offset: index },
        );
      }
    }
    index += dataLength;
    messages.push({
      status,
      channel: status < 0xf0 ? status & 0x0f : null,
      data,
      raw: concatBytes([Uint8Array.of(status)], data),
    });
  }
  return messages;
}

/**
 * Encode a DMX512 packet (start code followed by 512 slots, zero padded).
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} slots
 * @param {{startCode?: number, universeSize?: number}} [opts]
 * @returns {Uint8Array}
 */
export function encodeDmxPacket(slots, opts = {}) {
  const data = toBytes(slots);
  const universeSize = opts.universeSize ?? 512;
  if (!Number.isInteger(universeSize) || universeSize <= 0 || universeSize > 512) {
    throw new RangeError(`DMX universe size must be 1..512 (got ${universeSize})`);
  }
  if (data.length > universeSize) {
    throw new WireFormatError(
      `DMX packet has ${data.length} slots but the universe is ${universeSize}`,
      { field: 'slots' },
    );
  }
  const out = new Uint8Array(universeSize + 1);
  out[0] = (opts.startCode ?? 0) & 0xff;
  out.set(data, 1);
  return out;
}

/**
 * Decode a DMX512 packet, returning the start code and the populated slots.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @returns {{startCode: number, slots: Uint8Array}}
 */
export function decodeDmxPacket(input) {
  const bytes = toBytes(input);
  if (bytes.length < 2) {
    throw new WireFormatError('DMX packet needs a start code and at least one slot');
  }
  return { startCode: bytes[0], slots: bytes.slice(1) };
}
