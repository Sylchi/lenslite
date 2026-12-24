/**
 * ESP application image codec (the `esp_image_header_t` format).
 *
 * Layout, matching ESP-IDF and esptool:
 *
 *   +0   24-byte image header (magic 0xE9, segment count, flash settings,
 *        entry address, chip id, revision range, appended-hash flag)
 *   +24  per segment: u32 load address, u32 data length, `length` bytes
 *   ...  0x00 padding so that `segments + checksum` is 16-byte aligned,
 *        with the checksum byte in the last byte of that block
 *   ...  optional 32-byte SHA-256 over the padded block including checksum
 *
 * The checksum starts at 0xEF and is the XOR of every header/segment byte.
 * Both the checksum and the appended hash are optional on decode but are
 * produced by default: a bare-metal image that nothing verifies is still valid
 * to the ROM loader, while a bootloader or `msr esp verify` can check it.
 */

import { createHash } from '../platform/crypto.js';

import { EspError } from '../errors.js';

export const ESP_IMAGE_MAGIC = 0xe9;
export const ESP_IMAGE_HEADER_SIZE = 24;
export const ESP_IMAGE_SEGMENT_HEADER_SIZE = 8;
export const ESP_IMAGE_MAX_SEGMENTS = 16;
export const ESP_IMAGE_CHECKSUM_INITIAL = 0xef;
export const ESP_IMAGE_HASH_LEN = 32;
export const ESP_BOOTLOADER_OFFSET = 0x1000;
export const ESP_PARTITION_TABLE_OFFSET = 0x8000;
export const ESP_APP_OFFSET = 0x10000;

/** Chip ids from `esp_app_format.h` / `esp_chip_id_t`. */
export const ESP_CHIP_IDS = Object.freeze({
  esp32: 0x0000,
  esp32s2: 0x0002,
  esp32c3: 0x0005,
  esp32s3: 0x0009,
  esp32c2: 0x000c,
  esp32c6: 0x000d,
  esp32h2: 0x0010,
  esp32p4: 0x0012,
  esp32c61: 0x0014,
  esp32c5: 0x0017,
  esp32h21: 0x0019,
  esp32h4: 0x001c,
  esp32s31: 0x0020,
});

export const ESP_FLASH_MODES = Object.freeze({
  qio: 0, qout: 1, dio: 2, dout: 3, fast_read: 4, slow_read: 5,
});

export const ESP_FLASH_SIZES = Object.freeze({
  '1MB': 0, '2MB': 1, '4MB': 2, '8MB': 3,
  '16MB': 4, '32MB': 5, '64MB': 6, '128MB': 7,
});

export const ESP_FLASH_FREQUENCIES = Object.freeze({
  '40m': 0, '40': 0, '26m': 1, '26': 1, '20m': 2, '20': 2,
  '80m': 0xf, '80': 0xf,
});

/** @param {number|string} value @param {Record<string, number>} table @param {string} what */
function lookup(value, table, what) {
  if (typeof value === 'number') return value;
  const key = String(value).trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(table, key)) return table[key];
  const upper = String(value).trim().toUpperCase();
  if (Object.prototype.hasOwnProperty.call(table, upper)) return table[upper];
  throw new EspError(`unknown ${what} "${value}" (known: ${Object.keys(table).join(', ')})`);
}

/**
 * @param {number|string} value @param {string} what
 * @returns {number}
 */
export function chipId(value) {
  if (value === undefined) return ESP_CHIP_IDS.esp32;
  if (typeof value === 'number') return value & 0xffff;
  const key = String(value).trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(ESP_CHIP_IDS, key)) return ESP_CHIP_IDS[key];
  return Number.parseInt(key, 0);
}

/**
 * @typedef {Object} ImageSegment
 * @property {number} loadAddr
 * @property {Uint8Array|Buffer} data
 */

/**
 * @typedef {Object} AppImageOptions
 * @property {ImageSegment[]} segments
 * @property {number} entry
 * @property {string|number} [chip]
 * @property {string|number} [flashMode]
 * @property {string|number} [flashSize]
 * @property {string|number} [flashFreq]
 * @property {number} [wpPin]
 * @property {number[]} [spiPinDrv]
 * @property {number} [minChipRev]
 * @property {number} [minChipRevFull]
 * @property {number} [maxChipRevFull]
 * @property {number[]} [reserved]
 * @property {boolean} [hash]
 */

/**
 * @param {AppImageOptions} opts
 * @returns {Buffer}
 */
export function encodeAppImage(opts) {
  const segments = opts.segments || [];
  if (segments.length === 0) throw new EspError('an ESP image needs at least one segment');
  if (segments.length > ESP_IMAGE_MAX_SEGMENTS) {
    throw new EspError(
      `an ESP image holds at most ${ESP_IMAGE_MAX_SEGMENTS} segments; got ${segments.length}`);
  }
  if (!Number.isInteger(opts.entry)) {
    throw new EspError('entry address is required and must be a 32-bit integer');
  }

  const header = Buffer.alloc(ESP_IMAGE_HEADER_SIZE);
  header.writeUInt8(ESP_IMAGE_MAGIC, 0);
  header.writeUInt8(segments.length, 1);
  header.writeUInt8(lookup(opts.flashMode ?? 'dio', ESP_FLASH_MODES, 'flash mode') & 0xff, 2);
  const freq = lookup(opts.flashFreq ?? '40m', ESP_FLASH_FREQUENCIES, 'flash frequency') & 0xf;
  const size = lookup(opts.flashSize ?? '4MB', ESP_FLASH_SIZES, 'flash size') & 0xf;
  header.writeUInt8((size << 4) | freq, 3);
  header.writeUInt32LE(opts.entry >>> 0, 4);
  header.writeUInt8(opts.wpPin ?? 0xee, 8);
  const drv = opts.spiPinDrv ?? [0, 0, 0];
  if (drv.length !== 3) throw new EspError('spiPinDrv must contain exactly three bytes');
  drv.forEach((byte, i) => header.writeUInt8(byte & 0xff, 9 + i));
  const chip = chipId(opts.chip);
  if (!Number.isInteger(chip) || chip < 0 || chip > 0xffff) {
    throw new EspError(`invalid chip id "${opts.chip}"`);
  }
  header.writeUInt16LE(chip, 12);
  header.writeUInt8(opts.minChipRev ?? 0, 14);
  header.writeUInt16LE(opts.minChipRevFull ?? 0, 15);
  header.writeUInt16LE(opts.maxChipRevFull ?? 0xffff, 17);
  const reserved = opts.reserved ?? [0, 0, 0, 0];
  if (reserved.length !== 4) throw new EspError('reserved must contain exactly four bytes');
  reserved.forEach((byte, i) => header.writeUInt8(byte & 0xff, 19 + i));
  header.writeUInt8(opts.hash === false ? 0 : 1, 23);

  /** @type {Buffer[]} */
  const parts = [header];
  for (const segment of segments) {
    if (!Number.isInteger(segment.loadAddr) || segment.loadAddr < 0 || segment.loadAddr > 0xffffffff) {
      throw new EspError(`invalid segment load address ${segment.loadAddr}`);
    }
    const raw = Buffer.from(segment.data);
    const padded = (raw.length + 3) & ~3;
    const data = Buffer.alloc(padded);
    raw.copy(data);
    const segHeader = Buffer.alloc(ESP_IMAGE_SEGMENT_HEADER_SIZE);
    segHeader.writeUInt32LE(segment.loadAddr >>> 0, 0);
    segHeader.writeUInt32LE(padded >>> 0, 4);
    parts.push(segHeader, data);
  }
  const body = Buffer.concat(parts);

  // The loader folds the image a 32-bit word at a time starting at 0xEF; over
  // an aligned header/segment stream that is the XOR of every byte.
  let checksum = ESP_IMAGE_CHECKSUM_INITIAL;
  for (const byte of body) checksum ^= byte;

  const paddedLength = (body.length + 16) & ~15; // align(body + 1, 16)
  const block = Buffer.alloc(paddedLength);
  body.copy(block, 0);
  block[paddedLength - 1] = checksum;

  if (opts.hash === false) return block;
  return Buffer.concat([block, createHash('sha256').update(block).digest()]);
}

/**
 * @typedef {Object} ImageHeader
 * @property {number} magic
 * @property {number} segmentCount
 * @property {number} flashMode
 * @property {number} flashSize
 * @property {number} flashFreq
 * @property {number} entry
 * @property {number} wpPin
 * @property {number[]} spiPinDrv
 * @property {number} chip
 * @property {number} minChipRev
 * @property {number} minChipRevFull
 * @property {number} maxChipRevFull
 * @property {number[]} reserved
 * @property {boolean} hashAppended
 */

/**
 * @param {Uint8Array} bytes
 * @param {{verify?: boolean}} [opts]
 * @returns {{
 *   header: ImageHeader,
 *   segments: Array<ImageSegment & {offset: number, storageLength: number}>,
 *   checksum: number,
 *   computedChecksum: number,
 *   checksumOk: boolean,
 *   checksumOffset: number,
 *   hash: Buffer|null,
 *   computedHash: Buffer|null,
 *   hashOk: boolean,
 *   dataLength: number,
 *   imageLength: number,
 * }}
 */
export function decodeAppImage(bytes, opts = {}) {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (data.length < ESP_IMAGE_HEADER_SIZE) {
    throw new EspError(`image is ${data.length} bytes; need at least ${ESP_IMAGE_HEADER_SIZE}`);
  }
  if (data[0] !== ESP_IMAGE_MAGIC) {
    throw new EspError(
      `invalid image magic 0x${data[0].toString(16)} (expected 0x${ESP_IMAGE_MAGIC.toString(16)})`,
      { offset: 0 });
  }
  const segmentCount = data[1];
  if (segmentCount > ESP_IMAGE_MAX_SEGMENTS) {
    throw new EspError(
      `image declares ${segmentCount} segments; the limit is ${ESP_IMAGE_MAX_SEGMENTS}`,
      { offset: 1 });
  }

  /** @type {ImageHeader} */
  const header = {
    magic: data[0],
    segmentCount,
    flashMode: data[2],
    flashFreq: data[3] & 0xf,
    flashSize: data[3] >> 4,
    entry: data.readUInt32LE(4),
    wpPin: data.readUInt8(8),
    spiPinDrv: [data[9], data[10], data[11]],
    chip: data.readUInt16LE(12),
    minChipRev: data.readUInt8(14),
    minChipRevFull: data.readUInt16LE(15),
    maxChipRevFull: data.readUInt16LE(17),
    reserved: [data[19], data[20], data[21], data[22]],
    hashAppended: data[23] !== 0,
  };

  let offset = ESP_IMAGE_HEADER_SIZE;
  /** @type {Array<ImageSegment & {offset: number, storageLength: number}>} */
  const segments = [];
  for (let i = 0; i < segmentCount; i++) {
    if (offset + ESP_IMAGE_SEGMENT_HEADER_SIZE > data.length) {
      throw new EspError(`truncated segment ${i} header`, { offset });
    }
    const loadAddr = data.readUInt32LE(offset);
    const storageLength = data.readUInt32LE(offset + 4);
    if ((storageLength & 3) !== 0) {
      throw new EspError(`segment ${i} length 0x${storageLength.toString(16)} is not 4-byte aligned`,
        { offset });
    }
    const start = offset + ESP_IMAGE_SEGMENT_HEADER_SIZE;
    const end = start + storageLength;
    if (end > data.length) {
      throw new EspError(
        `segment ${i} ends at 0x${end.toString(16)} but the image is ${data.length} bytes`,
        { offset });
    }
    segments.push({
      loadAddr,
      data: data.subarray(start, end),
      offset: start,
      storageLength,
    });
    offset = end;
  }

  const dataLength = offset - ESP_IMAGE_HEADER_SIZE;
  let checksum = ESP_IMAGE_CHECKSUM_INITIAL;
  for (let i = 0; i < offset; i++) checksum ^= data[i];

  const paddedLength = (offset + 16) & ~15;
  if (paddedLength > data.length) {
    throw new EspError(
      `image needs ${paddedLength} bytes for its checksum block but is ${data.length} bytes`,
      { offset });
  }
  const storedChecksum = data[paddedLength - 1];
  const checksumOk = storedChecksum === checksum;

  let hash = null;
  let computedHash = null;
  let hashOk = false;
  if (header.hashAppended) {
    const hashEnd = paddedLength + ESP_IMAGE_HASH_LEN;
    if (hashEnd > data.length) {
      throw new EspError('image declares an appended SHA-256 but is truncated', { offset: paddedLength });
    }
    hash = data.subarray(paddedLength, hashEnd);
    computedHash = createHash('sha256').update(data.subarray(0, paddedLength)).digest();
    hashOk = hash.equals(computedHash);
  }

  if (opts.verify !== false) {
    if (!checksumOk) {
      throw new EspError(
        `checksum mismatch: computed 0x${checksum.toString(16)}, stored 0x${storedChecksum.toString(16)}`,
        { offset: paddedLength - 1 });
    }
    if (header.hashAppended && !hashOk) {
      throw new EspError(
        `SHA-256 mismatch: computed ${computedHash?.toString('hex')}, ` +
        `stored ${hash?.toString('hex')}`,
        { offset: paddedLength });
    }
  }

  return {
    header,
    segments,
    checksum: storedChecksum,
    computedChecksum: checksum,
    checksumOk,
    checksumOffset: paddedLength - 1,
    hash,
    computedHash,
    hashOk,
    dataLength,
    imageLength: paddedLength + (header.hashAppended ? ESP_IMAGE_HASH_LEN : 0),
  };
}
