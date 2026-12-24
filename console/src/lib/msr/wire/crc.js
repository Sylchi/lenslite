/**
 * CRC engines used by the wire-protocol codecs.
 *
 * The generic engine is the textbook Ross Williams model (width <= 32,
 * reflected or non-reflected). Named helpers cover the exact parameter sets
 * used by SMBus, 1-Wire, HDLC/PPP, USB, USB-PD and MIPI. The check values in
 * the tests are the published `"123456789"` vectors, so a wrong polynomial or
 * reflection flag cannot hide behind a round-trip test.
 */

import { toBytes } from '../stdlib/bytes.js';

/** @param {number} value @param {number} bits @returns {number} */
function reflect(value, bits) {
  let result = 0;
  for (let i = 0; i < bits; i++) {
    result = (result << 1) | (value & 1);
    value >>>= 1;
  }
  return result >>> 0;
}

/**
 * Generic CRC engine.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]|string} input
 * @param {{
 *   width?: number,
 *   poly?: number,
 *   init?: number,
 *   refin?: boolean,
 *   refout?: boolean,
 *   xorout?: number,
 * }} [opts]
 * @returns {number}
 */
export function crc(input, opts = {}) {
  const width = opts.width ?? 32;
  if (!Number.isInteger(width) || width < 8 || width > 32) {
    throw new RangeError(`CRC width must be an integer from 8 to 32 (got ${width})`);
  }
  const poly = (opts.poly ?? 0x04c11db7) >>> 0;
  const init = (opts.init ?? 0) >>> 0;
  const refin = opts.refin ?? false;
  const refout = opts.refout ?? false;
  const xorout = (opts.xorout ?? 0) >>> 0;
  const mask = width === 32 ? 0xffffffff : ((1 << width) - 1) >>> 0;
  const top = 1 << (width - 1);
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : toBytes(input);

  let value = init & mask;
  for (const byte of data) {
    const bits = refin ? reflect(byte, 8) : byte;
    value ^= (bits << (width - 8)) & mask;
    for (let i = 0; i < 8; i++) {
      if ((value & top) !== 0) value = ((value << 1) ^ poly) & mask;
      else value = (value << 1) & mask;
    }
  }
  value = refout ? reflect(value, width) : value;
  return ((value ^ xorout) & mask) >>> 0;
}

/** @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]|string} data */
export function crc8Smbus(data) {
  return crc(data, { width: 8, poly: 0x07, init: 0x00 });
}

/** Dallas/Maxim 1-Wire CRC-8 (poly 0x31, reflected). */
export function crc8Maxim(data) {
  return crc(data, { width: 8, poly: 0x31, init: 0x00, refin: true, refout: true });
}

/** CRC-8/ATM (poly 0x07, non-reflected). */
export function crc8Atm(data) {
  return crc(data, { width: 8, poly: 0x07, init: 0x00 });
}

/**
 * USB token CRC-5 (poly 0x05, reflected, final xor).
 *
 * The generic engine operates on whole bytes, so the 5-bit variant is
 * implemented directly: each byte is consumed least-significant bit first and
 * 0x14 is the reflected form of the 0x05 polynomial.
 */
export function crc5Usb(data) {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : toBytes(data);
  let value = 0x1f;
  for (const byte of bytes) {
    for (let bit = 0; bit < 8; bit++) {
      value ^= (byte >> bit) & 1;
      if (value & 1) value = (value >>> 1) ^ 0x14;
      else value >>>= 1;
    }
  }
  return (value ^ 0x1f) & 0x1f;
}

/** CRC-16/CCITT-FALSE (poly 0x1021, init 0xffff). */
export function crc16CcittFalse(data) {
  return crc(data, { width: 16, poly: 0x1021, init: 0xffff });
}

/** CRC-16/XMODEM (poly 0x1021, init 0x0000). */
export function crc16Xmodem(data) {
  return crc(data, { width: 16, poly: 0x1021, init: 0x0000 });
}

/** CRC-16/X-25, used by HDLC and PPP frame check sequences. */
export function crc16X25(data) {
  return crc(data, {
    width: 16,
    poly: 0x1021,
    init: 0xffff,
    refin: true,
    refout: true,
    xorout: 0xffff,
  });
}

/** CRC-16/USB (poly 0x8005, reflected, final xor). */
export function crc16Usb(data) {
  return crc(data, {
    width: 16,
    poly: 0x8005,
    init: 0xffff,
    refin: true,
    refout: true,
    xorout: 0xffff,
  });
}

/** CRC-16 used by MIPI CSI-2/DSI long packets (poly 0x1021, init 0xffff). */
export function crc16Mipi(data) {
  return crc(data, { width: 16, poly: 0x1021, init: 0xffff });
}

/** CRC-32/ISO-HDLC (Ethernet, zlib, gzip). */
export function crc32IsoHdlc(data) {
  return crc(data, {
    width: 32,
    poly: 0x04c11db7,
    init: 0xffffffff,
    refin: true,
    refout: true,
    xorout: 0xffffffff,
  });
}

/** CRC-32/MPEG-2 / USB-PD (non-reflected, init 0xffffffff, no final xor). */
export function crc32Mpeg2(data) {
  return crc(data, {
    width: 32,
    poly: 0x04c11db7,
    init: 0xffffffff,
  });
}
