/**
 * Pure-JS ESP32-family image tooling.
 *
 * `image.js` builds/parses `esp_image_header_t` application images,
 * `partition.js` converts between ESP-IDF partition CSV and the binary table,
 * and `elf.js` extracts loadable segments from a native ELF. No ESP-IDF or
 * esptool install is required, and none of these modules run external tools.
 */

export { EspError } from '../errors.js';
export {
  ESP_IMAGE_MAGIC, ESP_IMAGE_HEADER_SIZE, ESP_IMAGE_SEGMENT_HEADER_SIZE,
  ESP_IMAGE_MAX_SEGMENTS, ESP_IMAGE_CHECKSUM_INITIAL, ESP_IMAGE_HASH_LEN,
  ESP_BOOTLOADER_OFFSET, ESP_PARTITION_TABLE_OFFSET, ESP_APP_OFFSET,
  ESP_CHIP_IDS, ESP_FLASH_MODES, ESP_FLASH_SIZES, ESP_FLASH_FREQUENCIES,
  chipId, encodeAppImage, decodeAppImage,
} from './image.js';
export {
  PARTITION_TABLE_OFFSET, PARTITION_TABLE_SECTOR_SIZE,
  PARTITION_TABLE_MAX_LEN, PARTITION_ENTRY_SIZE, PARTITION_ENTRY_LABEL_LEN,
  PARTITION_MAGIC, PARTITION_MD5_MARKER, PARTITION_TYPE, PARTITION_FLAGS,
  APP_SUBTYPES, DATA_SUBTYPES, partitionAlignment, parsePartitionInt,
  parsePartitionLine, parsePartitionCsv, normalizePartitionTable,
  encodePartitionEntry, encodePartitionTable, partitionCsvToBinary,
  decodePartitionEntry, decodePartitionTable, partitionTableToCsv,
} from './partition.js';
export { segmentsFromElf, ELF_MAGIC, PT_LOAD } from './elf.js';
