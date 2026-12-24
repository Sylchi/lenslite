/**
 * Chromium OS EC command protocol over the MEC LPC window.
 *
 * This is the wire half of what a driver does: the EC exposes a command
 * register, a data register and a 256-byte command packet inside the 16-bit I/O
 * port space. Everything here is pure arithmetic over byte arrays — packing a
 * version-3 request, folding the checksum and decoding the version-3 response.
 * The instruction stream that moves those bytes lives in `machine.js`.
 *
 * Port map (MEC1521H, Framework 13 AMD):
 *
 *   0x200        data register (response status byte)
 *   0x204        command register (status bits, then 0xDA to trigger)
 *   0x800..0x8ff command packet / ACPI memory map
 *   0x802        MEC LPC address register (16-bit, little-endian)
 *   0x804..0x807 MEC LPC data registers (two 16-bit words)
 *
 * The EC's own memory map starts at EC address 0x100 on MEC parts; offset 0
 * holds the two-byte "EC" identity that a driver probes before it trusts the
 * window.
 */

/** Port that returns the response status byte and carries protocol v3 data. */
export const HOST_DATA = 0x200;
/** Port whose low bits are the command interface status. */
export const HOST_CMD = 0x204;
/** Base of the 256-byte version-3 command packet in EC address space. */
export const HOST_ARGS = 0x800;
export const PACKET_SIZE = 0x100;

/** MEC LPC indirection registers. */
export const MEC_ADDR = 0x802;
export const MEC_DATA0 = 0x804;
export const MEC_DATA2 = 0x806;
export const MEC_BYTE_ACCESS = 0x00;
export const MEC_LONG_ACCESS_AUTOINCREMENT = 0x03;
/** MEC memory map base in EC address space. */
export const MEC_MEMMAP_OFFSET = 0x100;

/** Low byte of the address register for a byte access at `address`. */
export const mecByteAddress = (address) => (address & 0xfffc) | MEC_BYTE_ACCESS;
/** Low byte of the address register for a 32-bit autoincrement burst. */
export const mecBurstAddress = (address) => (address & 0xfffc) | MEC_LONG_ACCESS_AUTOINCREMENT;

/** Host interface status bits (port 0x204). */
export const STATUS_TO_HOST = 0x01;
export const STATUS_FROM_HOST = 0x02;
export const STATUS_PROCESSING = 0x04;
export const STATUS_LAST_CMD = 0x08;
export const STATUS_BURST = 0x10;
export const STATUS_SCI = 0x20;
export const STATUS_SMI = 0x40;
/** While any of these is set the EC cannot take a new command. */
export const STATUS_BUSY_MASK = STATUS_FROM_HOST | STATUS_PROCESSING;

/** Prefix byte written to HOST_CMD to announce a version-3 packet. */
export const PROTOCOL_3 = 0xda;

export const REQUEST_VERSION = 3;
export const RESPONSE_VERSION = 3;
export const REQUEST_HEADER_LEN = 8;
export const RESPONSE_HEADER_LEN = 8;

/** Result code returned by a successful command. */
export const EC_RES_SUCCESS = 0;

/** Command ids used by the backlight path. */
export const EC_CMD_HELLO = 0x0001;
export const EC_CMD_GET_VERSION = 0x0002;
export const EC_CMD_PWM_GET_KEYBOARD_BACKLIGHT = 0x0022;
export const EC_CMD_PWM_SET_KEYBOARD_BACKLIGHT = 0x0023;

/** Memory-map offset of the two-byte EC identity. */
export const MEMMAP_ID = 0x00;
/** Memory-map offset holding keyboard backlight percent (0..100). */
export const MEMMAP_KB_BACKLIGHT = 0x1f;

/** Thrown when a packet cannot be represented on the wire. */
export class EcProtocolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EcProtocolError';
  }
}

/**
 * Fold a byte string into the one's-complement checksum the EC expects: every
 * byte summed with wraparound, then negated. A valid request or response
 * (header plus data) adds up to zero.
 *
 * @param {ArrayLike<number>} bytes
 * @returns {number} checksum byte
 */
export function checksum8(bytes) {
  let sum = 0;
  for (let i = 0; i < bytes.length; i++) sum = (sum + (bytes[i] & 0xff)) & 0xff;
  return (-sum) & 0xff;
}

/**
 * Pack a version-3 host request. The returned buffer is exactly header plus
 * data; the caller writes it at EC address 0x800 and then writes `PROTOCOL_3`
 * to `HOST_CMD`.
 *
 * @param {{command: number, version?: number, data?: ArrayLike<number>}} req
 * @returns {Uint8Array}
 */
export function packRequest({ command, version = 0, data = [] }) {
  if (!Number.isInteger(command) || command < 0 || command > 0xffff) {
    throw new EcProtocolError(`command must be a 16-bit integer (got ${command})`);
  }
  if (!Number.isInteger(version) || version < 0 || version > 0xff) {
    throw new EcProtocolError(`command version must be a byte (got ${version})`);
  }
  const payload = Array.from(data, (b) => b & 0xff);
  if (REQUEST_HEADER_LEN + payload.length > PACKET_SIZE) {
    throw new EcProtocolError(`request of ${payload.length} bytes exceeds the command packet`);
  }
  const out = new Uint8Array(REQUEST_HEADER_LEN + payload.length);
  out[0] = REQUEST_VERSION;
  out[1] = 0;
  out[2] = command & 0xff;
  out[3] = (command >> 8) & 0xff;
  out[4] = version;
  out[5] = 0;
  out[6] = payload.length & 0xff;
  out[7] = (payload.length >> 8) & 0xff;
  out.set(payload, REQUEST_HEADER_LEN);
  out[1] = checksum8(out);
  return out;
}

/**
 * Request body for `PwmSetKeyboardBacklight`: a single brightness percentage.
 *
 * @param {number} percent 0 turns the backlight off
 * @returns {Uint8Array}
 */
export function packSetKeyboardBacklight(percent) {
  if (!Number.isInteger(percent) || percent < 0 || percent > 100) {
    throw new EcProtocolError(`backlight percent must be 0..100 (got ${percent})`);
  }
  return Uint8Array.of(percent);
}

/**
 * Request body for `PwmGetKeyboardBacklight` is empty.
 * @returns {Uint8Array}
 */
export function packGetKeyboardBacklight() {
  return new Uint8Array(0);
}

/**
 * Decode the eight-byte version-3 response header the EC leaves at 0x800.
 *
 * @param {ArrayLike<number>} bytes
 * @returns {{version: number, checksum: number, result: number, dataLength: number, reserved: number}}
 */
export function decodeResponseHeader(bytes) {
  if (!bytes || bytes.length < RESPONSE_HEADER_LEN) {
    throw new EcProtocolError(`response header needs ${RESPONSE_HEADER_LEN} bytes (got ${bytes ? bytes.length : 0})`);
  }
  return {
    version: bytes[0] & 0xff,
    checksum: bytes[1] & 0xff,
    result: (bytes[2] & 0xff) | ((bytes[3] & 0xff) << 8),
    dataLength: (bytes[4] & 0xff) | ((bytes[5] & 0xff) << 8),
    reserved: (bytes[6] & 0xff) | ((bytes[7] & 0xff) << 8),
  };
}

/**
 * Decode the `PwmGetKeyboardBacklight` response body.
 * @param {ArrayLike<number>} bytes at least two bytes: percent, enabled
 */
export function decodeKeyboardBacklight(bytes) {
  if (!bytes || bytes.length < 2) {
    throw new EcProtocolError(`backlight response needs 2 bytes (got ${bytes ? bytes.length : 0})`);
  }
  return { percent: bytes[0] & 0xff, enabled: (bytes[1] & 0xff) !== 0 };
}

/**
 * Split an eight-byte burst payload into the two 16-bit words the MEC data
 * registers take, little-endian, so an emitted `out dx, ax` sequence can be
 * checked against the buffer without re-deriving the layout.
 *
 * @param {ArrayLike<number>} bytes
 * @returns {number[]} one value per 16-bit register write
 */
export function toWordWrites(bytes) {
  const words = [];
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    words.push((bytes[i] & 0xff) | ((bytes[i + 1] & 0xff) << 8));
  }
  return words;
}
