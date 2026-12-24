/**
 * Wire-protocol codecs and transaction-level bus/device models.
 *
 * The modules are pure JavaScript and have no I/O of their own. Import the
 * specific module for a protocol, or use this barrel when a tool needs to
 * discover every codec.
 */

export { WireError, WireFormatError, WireProtocolError, WireUnsupportedError } from '../errors.js';
export * from './crc.js';
export * from './i2c.js';
export * from './spi.js';
export * from './uart.js';
export * from './onewire.js';
export * from './can.js';
export * from './usb.js';
export * from './hidi2c.js';
export * from './mipi.js';
