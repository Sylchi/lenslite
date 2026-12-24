/**
 * Pure-JS Brotli decoder (RFC 7932).
 *
 *   const bytes = brotliDecompress(compressed, expectedLength);
 *
 * The decoder is intentionally one-shot: it takes a complete stream and
 * returns the complete uncompressed byte array. That is the shape WOFF2 and
 * the rest of this toolchain need, and it keeps the state machine small.
 *
 * The Huffman table construction, context modelling tables and dictionary
 * transforms are ported from Google's reference decoder (`brotli/js/decode.js`,
 * Apache-2.0). The static dictionary lives in `brotli-dictionary.js`.
 */

import { toBytes } from './bytes.js';
import { brotliDictionary } from './brotli-dictionary.js';

export class BrotliError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'BrotliError';
  }
}

const DEFAULT_CODE_LENGTH = 8;
const CODE_LENGTH_REPEAT_CODE = 16;
const NUM_LITERAL_CODES = 256;
const NUM_INSERT_AND_COPY_CODES = 704;
const NUM_BLOCK_LENGTH_CODES = 26;
const NUM_DISTANCE_SHORT_CODES = 16;
const LITERAL_CONTEXT_BITS = 6;
const DISTANCE_CONTEXT_BITS = 2;
const MAX_HUFFMAN_TABLE_SIZE = 1080;
const MAX_HUFFMAN_BITS = 15;

const CODE_LENGTH_CODE_ORDER = new Uint8Array([
  1, 2, 3, 4, 0, 5, 17, 6, 16, 7, 8, 9, 10, 11, 12, 13, 14, 15,
]);

const DISTANCE_SHORT_CODE_INDEX_OFFSET = new Uint8Array([
  3, 2, 1, 0, 3, 3, 3, 3, 3, 3, 2, 2, 2, 2, 2, 2,
]);
const DISTANCE_SHORT_CODE_VALUE_OFFSET = new Int8Array([
  0, 0, 0, 0, -1, 1, -2, 2, -3, 3, -1, 1, -2, 2, -3, 3,
]);

const BLOCK_LENGTH_PREFIX = [
  [1, 2], [5, 2], [9, 2], [13, 2],
  [17, 3], [25, 3], [33, 3], [41, 3],
  [49, 4], [65, 4], [81, 4], [97, 4],
  [113, 5], [145, 5], [177, 5], [209, 5],
  [241, 6], [305, 6], [369, 7], [497, 8],
  [753, 9], [1265, 10], [2289, 11], [4337, 12],
  [8433, 13], [16625, 24],
];

const INSERT_LENGTH_PREFIX = [
  [0, 0], [1, 0], [2, 0], [3, 0],
  [4, 0], [5, 0], [6, 1], [8, 1],
  [10, 2], [14, 2], [18, 3], [26, 3],
  [34, 4], [50, 4], [66, 5], [98, 5],
  [130, 6], [194, 7], [322, 8], [578, 9],
  [1090, 10], [2114, 12], [6210, 14], [22594, 24],
];

const COPY_LENGTH_PREFIX = [
  [2, 0], [3, 0], [4, 0], [5, 0],
  [6, 0], [7, 0], [8, 0], [9, 0],
  [10, 1], [12, 1], [14, 2], [18, 2],
  [22, 3], [30, 3], [38, 4], [54, 4],
  [70, 5], [102, 5], [134, 6], [198, 7],
  [326, 8], [582, 9], [1094, 10], [2118, 24],
];

const INSERT_RANGE_LUT = [0, 0, 8, 8, 0, 16, 8, 16, 16];
const COPY_RANGE_LUT = [0, 8, 0, 8, 16, 0, 16, 8, 16];

const DICTIONARY_OFFSETS_BY_LENGTH = new Uint32Array([
  0, 0, 0, 0, 0, 4096, 9216, 21504, 35840, 44032,
  53248, 63488, 74752, 87040, 93696, 100864, 104704, 106752, 108928, 113536,
  115968, 118528, 119872, 121280, 122016,
]);

const DICTIONARY_SIZE_BITS_BY_LENGTH = new Uint8Array([
  0, 0, 0, 0, 10, 10, 11, 11, 10, 10,
  10, 10, 10, 9, 9, 8, 7, 7, 8, 7,
  7, 6, 6, 5, 5,
]);

const MIN_DICTIONARY_WORD_LENGTH = 4;
const MAX_DICTIONARY_WORD_LENGTH = 24;

/* Common context lookup table (1280 bytes) from RFC 7932 section 7.1. */
const CONTEXT_LOOKUP = new Uint8Array([
  /* UTF8, last byte: ASCII range. */
  0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 4, 0, 0, 4, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  8, 12, 16, 12, 12, 20, 12, 16, 24, 28, 12, 12, 32, 12, 36, 12,
  44, 44, 44, 44, 44, 44, 44, 44, 44, 44, 32, 32, 24, 40, 28, 12,
  12, 48, 52, 52, 52, 48, 52, 52, 52, 48, 52, 52, 52, 52, 52, 48,
  52, 52, 52, 52, 52, 48, 52, 52, 52, 52, 52, 24, 12, 28, 12, 12,
  12, 56, 60, 60, 60, 56, 60, 60, 60, 56, 60, 60, 60, 60, 60, 56,
  60, 60, 60, 60, 60, 56, 60, 60, 60, 60, 60, 24, 12, 28, 12, 0,
  /* UTF8 continuation byte range. */
  0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1,
  0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1,
  0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1,
  0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1,
  /* UTF8 lead byte range. */
  2, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2, 3,
  2, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2, 3,
  2, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2, 3,
  2, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2, 3,
  /* UTF8, second last byte: ASCII range. */
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
  2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1,
  1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2,
  2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1,
  1, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3,
  3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 1, 1, 1, 1, 0,
  /* UTF8 continuation byte range. */
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  /* UTF8 lead byte range. */
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2,
  2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2,
  /* SIGNED, second last byte. */
  0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
  2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2,
  2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2,
  2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2,
  3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3,
  3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3,
  3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3,
  3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3,
  4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4,
  4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4,
  4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4,
  4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4,
  5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5,
  5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5,
  5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5,
  6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 7,
  /* SIGNED, last byte (values shifted by 3 bits). */
  0, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8,
  16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16,
  16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16,
  16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16,
  24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24,
  24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24,
  24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24,
  24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24,
  32, 32, 32, 32, 32, 32, 32, 32, 32, 32, 32, 32, 32, 32, 32, 32,
  32, 32, 32, 32, 32, 32, 32, 32, 32, 32, 32, 32, 32, 32, 32, 32,
  32, 32, 32, 32, 32, 32, 32, 32, 32, 32, 32, 32, 32, 32, 32, 32,
  32, 32, 32, 32, 32, 32, 32, 32, 32, 32, 32, 32, 32, 32, 32, 32,
  40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40,
  40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40,
  40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40, 40,
  48, 48, 48, 48, 48, 48, 48, 48, 48, 48, 48, 48, 48, 48, 48, 56,
  /* LSB6, last byte. */
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
  16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31,
  32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47,
  48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63,
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
  16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31,
  32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47,
  48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63,
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
  16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31,
  32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47,
  48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63,
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
  16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31,
  32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47,
  48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63,
  /* MSB6, last byte. */
  0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3,
  4, 4, 4, 4, 5, 5, 5, 5, 6, 6, 6, 6, 7, 7, 7, 7,
  8, 8, 8, 8, 9, 9, 9, 9, 10, 10, 10, 10, 11, 11, 11, 11,
  12, 12, 12, 12, 13, 13, 13, 13, 14, 14, 14, 14, 15, 15, 15, 15,
  16, 16, 16, 16, 17, 17, 17, 17, 18, 18, 18, 18, 19, 19, 19, 19,
  20, 20, 20, 20, 21, 21, 21, 21, 22, 22, 22, 22, 23, 23, 23, 23,
  24, 24, 24, 24, 25, 25, 25, 25, 26, 26, 26, 26, 27, 27, 27, 27,
  28, 28, 28, 28, 29, 29, 29, 29, 30, 30, 30, 30, 31, 31, 31, 31,
  32, 32, 32, 32, 33, 33, 33, 33, 34, 34, 34, 34, 35, 35, 35, 35,
  36, 36, 36, 36, 37, 37, 37, 37, 38, 38, 38, 38, 39, 39, 39, 39,
  40, 40, 40, 40, 41, 41, 41, 41, 42, 42, 42, 42, 43, 43, 43, 43,
  44, 44, 44, 44, 45, 45, 45, 45, 46, 46, 46, 46, 47, 47, 47, 47,
  48, 48, 48, 48, 49, 49, 49, 49, 50, 50, 50, 50, 51, 51, 51, 51,
  52, 52, 52, 52, 53, 53, 53, 53, 54, 54, 54, 54, 55, 55, 55, 55,
  56, 56, 56, 56, 57, 57, 57, 57, 58, 58, 58, 58, 59, 59, 59, 59,
  60, 60, 60, 60, 61, 61, 61, 61, 62, 62, 62, 62, 63, 63, 63, 63,
  /* LSB6/MSB6, second last byte. */
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
]);

const CONTEXT_LOOKUP_OFFSETS = new Uint16Array([
  1024, 1536, /* LSB6 */
  1280, 1536, /* MSB6 */
  0, 256,     /* UTF8 */
  768, 512,   /* SIGNED */
]);

/* Dictionary transforms (RFC 7932 section 8). */
const OMIT_FIRST_1 = 12;
const OMIT_LAST_1 = 1;
const UPPERCASE_FIRST = 10;
const UPPERCASE_ALL = 11;

/** @param {string} prefix @param {number} transform @param {string} suffix */
function transform(prefix, transform, suffix) {
  return {
    prefix: Uint8Array.from(prefix, (ch) => ch.charCodeAt(0)),
    transform,
    suffix: Uint8Array.from(suffix, (ch) => ch.charCodeAt(0)),
  };
}

const TRANSFORMS = [
  transform('', 0, ''), transform('', 0, ' '), transform(' ', 0, ' '),
  transform('', 12, ''), transform('', 10, ' '), transform('', 0, ' the '),
  transform(' ', 0, ''), transform('s ', 0, ' '), transform('', 0, ' of '),
  transform('', 10, ''), transform('', 0, ' and '), transform('', 13, ''),
  transform('', 1, ''), transform(', ', 0, ' '), transform('', 0, ', '),
  transform(' ', 10, ' '), transform('', 0, ' in '), transform('', 0, ' to '),
  transform('e ', 0, ' '), transform('', 0, '"'), transform('', 0, '.'),
  transform('', 0, '">'), transform('', 0, '\n'), transform('', 3, ''),
  transform('', 0, ']'), transform('', 0, ' for '), transform('', 14, ''),
  transform('', 2, ''), transform('', 0, ' a '), transform('', 0, ' that '),
  transform(' ', 10, ''), transform('', 0, '. '), transform('.', 0, ''),
  transform(' ', 0, ', '), transform('', 15, ''), transform('', 0, ' with '),
  transform('', 0, "'"), transform('', 0, ' from '), transform('', 0, ' by '),
  transform('', 16, ''), transform('', 17, ''), transform(' the ', 0, ''),
  transform('', 4, ''), transform('', 0, '. The '), transform('', 11, ''),
  transform('', 0, ' on '), transform('', 0, ' as '), transform('', 0, ' is '),
  transform('', 7, ''), transform('', 1, 'ing '), transform('', 0, '\n\t'),
  transform('', 0, ':'), transform(' ', 0, '. '), transform('', 0, 'ed '),
  transform('', 20, ''), transform('', 18, ''), transform('', 6, ''),
  transform('', 0, '('), transform('', 10, ', '), transform('', 8, ''),
  transform('', 0, ' at '), transform('', 0, 'ly '), transform(' the ', 0, ' of '),
  transform('', 5, ''), transform('', 9, ''), transform(' ', 10, ', '),
  transform('', 10, '"'), transform('.', 0, '('), transform('', 11, ' '),
  transform('', 10, '">'), transform('', 0, '="'), transform(' ', 0, '.'),
  transform('.com/', 0, ''), transform(' the ', 0, ' of the '),
  transform('', 10, "'"), transform('', 0, '. This '), transform('', 0, ','),
  transform('.', 0, ' '), transform('', 10, '('), transform('', 10, '.'),
  transform('', 0, ' not '), transform(' ', 0, '="'), transform('', 0, 'er '),
  transform(' ', 11, ' '), transform('', 0, 'al '), transform(' ', 11, ''),
  transform('', 0, "='"), transform('', 11, '"'), transform('', 10, '. '),
  transform(' ', 0, '('), transform('', 0, 'ful '), transform(' ', 10, '. '),
  transform('', 0, 'ive '), transform('', 0, 'less '), transform('', 11, "'"),
  transform('', 0, 'est '), transform(' ', 10, '.'), transform('', 11, '">'),
  transform(' ', 0, "='"), transform('', 10, ','), transform('', 0, 'ize '),
  transform('', 11, '.'), transform('\xc2\xa0', 0, ''), transform(' ', 0, ','),
  transform('', 10, '="'), transform('', 11, '="'), transform('', 0, 'ous '),
  transform('', 11, ', '), transform('', 10, "='"), transform(' ', 10, ','),
  transform(' ', 11, '="'), transform(' ', 11, ', '), transform('', 11, ','),
  transform('', 11, '('), transform('', 11, '. '), transform(' ', 11, '.'),
  transform('', 11, "='"), transform(' ', 11, '. '), transform(' ', 10, '="'),
  transform(' ', 11, "='"), transform(' ', 10, "='"),
];

const NUM_TRANSFORMS = TRANSFORMS.length;

class BitReader {
  /** @param {Uint8Array} data */
  constructor(data) {
    this.data = data;
    this.bitPos = 0;
  }

  /** @param {number} count */
  readBits(count) {
    if (count === 0) return 0;
    if (this.bitPos + count > this.data.length * 8) {
      throw new BrotliError('unexpected end of Brotli stream');
    }
    let value = 0;
    for (let i = 0; i < count; i++) {
      const pos = this.bitPos + i;
      const byte = this.data[pos >>> 3];
      value |= ((byte >>> (pos & 7)) & 1) << i;
    }
    this.bitPos += count;
    return value >>> 0;
  }

  /** @param {number} count */
  peekBits(count) {
    let value = 0;
    for (let i = 0; i < count; i++) {
      const pos = this.bitPos + i;
      const byte = (pos >>> 3) < this.data.length ? this.data[pos >>> 3] : 0;
      value |= ((byte >>> (pos & 7)) & 1) << i;
    }
    return value >>> 0;
  }

  /** @param {number} count */
  skipBits(count) {
    this.bitPos += count;
    if (this.bitPos > this.data.length * 8) {
      throw new BrotliError('unexpected end of Brotli stream');
    }
  }

  alignToByte() {
    const pad = (8 - (this.bitPos & 7)) & 7;
    if (pad) this.readBits(pad);
  }
}

function decodeWindowBits(br) {
  if (br.readBits(1) === 0) return 16;
  const n = br.readBits(3);
  if (n > 0) return 17 + n;
  const m = br.readBits(3);
  if (m > 0) return 8 + m;
  return 17;
}

function decodeVarLenUint8(br) {
  if (!br.readBits(1)) return 0;
  const nbits = br.readBits(3);
  if (nbits === 0) return 1;
  return br.readBits(nbits) + (1 << nbits);
}

/**
 * @typedef {{rootBits:number, bits:Uint8Array, values:Int32Array}} HuffmanTable
 */

/** @param {number} key @param {number} len */
function nextKey(key, len) {
  let step = 1 << (len - 1);
  while (key & step) step >>= 1;
  return (key & (step - 1)) + step;
}

/** @param {Uint8Array} bits @param {Int32Array} values */
function replicateValue(bits, values, index, step, end, codeBits, codeValue) {
  do {
    end -= step;
    bits[index + end] = codeBits;
    values[index + end] = codeValue;
  } while (end > 0);
}

function nextTableBitSize(count, len, rootBits) {
  let left = 1 << (len - rootBits);
  while (len < MAX_HUFFMAN_BITS) {
    left -= count[len];
    if (left <= 0) break;
    len++;
    left <<= 1;
  }
  return len - rootBits;
}

/**
 * Build a two-level Huffman decoding table.
 * @param {number} rootBits
 * @param {Uint8Array|number[]} codeLengths
 * @returns {HuffmanTable}
 */
function buildHuffmanTable(rootBits, codeLengths) {
  const count = new Int32Array(MAX_HUFFMAN_BITS + 1);
  const offset = new Int32Array(MAX_HUFFMAN_BITS + 1);
  const sorted = new Int32Array(codeLengths.length);
  for (let symbol = 0; symbol < codeLengths.length; symbol++) {
    count[codeLengths[symbol]]++;
  }
  offset[1] = 0;
  for (let len = 1; len < MAX_HUFFMAN_BITS; len++) {
    offset[len + 1] = offset[len] + count[len];
  }
  for (let symbol = 0; symbol < codeLengths.length; symbol++) {
    const len = codeLengths[symbol];
    if (len !== 0) sorted[offset[len]++] = symbol;
  }

  const bits = new Uint8Array(MAX_HUFFMAN_TABLE_SIZE);
  const values = new Int32Array(MAX_HUFFMAN_TABLE_SIZE);
  let tableBits = rootBits;
  let tableSize = 1 << tableBits;
  let totalSize = tableSize;

  if (offset[MAX_HUFFMAN_BITS] === 1) {
    for (let key = 0; key < totalSize; key++) {
      bits[key] = 0;
      values[key] = sorted[0] & 0xffff;
    }
    return { rootBits, bits: bits.subarray(0, totalSize), values: values.subarray(0, totalSize) };
  }

  let key = 0;
  let symbol = 0;
  for (let len = 1, step = 2; len <= rootBits; len++, step <<= 1) {
    while (count[len] > 0) {
      replicateValue(bits, values, key, step, tableSize, len, sorted[symbol++]);
      key = nextKey(key, len);
      count[len]--;
    }
  }

  const mask = totalSize - 1;
  let low = -1;
  let table = 0;
  for (let len = rootBits + 1, step = 2; len <= MAX_HUFFMAN_BITS; len++, step <<= 1) {
    while (count[len] > 0) {
      if ((key & mask) !== low) {
        table += tableSize;
        tableBits = nextTableBitSize(count, len, rootBits);
        tableSize = 1 << tableBits;
        totalSize += tableSize;
        if (totalSize > MAX_HUFFMAN_TABLE_SIZE) {
          throw new BrotliError('Huffman table is too large');
        }
        low = key & mask;
        bits[low] = tableBits + rootBits;
        values[low] = table - low;
      }
      replicateValue(
        bits, values, table + (key >> rootBits), step, tableSize,
        len - rootBits, sorted[symbol++],
      );
      key = nextKey(key, len);
      count[len]--;
    }
  }

  return { rootBits, bits: bits.subarray(0, totalSize), values: values.subarray(0, totalSize) };
}

/** @param {HuffmanTable} table @param {BitReader} br */
function readSymbol(table, br) {
  const rootBits = table.rootBits;
  let index = br.peekBits(rootBits);
  let entryBits = table.bits[index];
  let entryValue = table.values[index];
  let consumedBits = entryBits;
  if (entryBits > rootBits) {
    index += entryValue + (br.peekBits(entryBits) >>> rootBits);
    entryBits = table.bits[index];
    entryValue = table.values[index];
    consumedBits = rootBits + entryBits;
  }
  if (consumedBits !== 0) br.skipBits(consumedBits);
  return entryValue;
}

/* Static 4-bit code used to read the code-length code lengths. */
const CODE_LENGTH_STATIC = [
  [2, 0], [2, 4], [2, 3], [3, 2],
  [2, 0], [2, 4], [2, 3], [4, 1],
  [2, 0], [2, 4], [2, 3], [3, 2],
  [2, 0], [2, 4], [2, 3], [4, 5],
];

/** @param {Uint8Array} codeLengthCodeLengths @param {number} numSymbols @param {Uint8Array} codeLengths @param {BitReader} br */
function readHuffmanCodeLengths(codeLengthCodeLengths, numSymbols, codeLengths, br) {
  const table = buildHuffmanTable(5, codeLengthCodeLengths);
  let symbol = 0;
  let prevCodeLen = DEFAULT_CODE_LENGTH;
  let repeat = 0;
  let repeatCodeLen = 0;
  let space = 32768;

  while (symbol < numSymbols && space > 0) {
    const codeLen = readSymbol(table, br);
    if (codeLen < CODE_LENGTH_REPEAT_CODE) {
      repeat = 0;
      codeLengths[symbol++] = codeLen;
      if (codeLen !== 0) {
        prevCodeLen = codeLen;
        space -= 32768 >> codeLen;
      }
    } else {
      const extraBits = codeLen - 14;
      const newLen = codeLen === CODE_LENGTH_REPEAT_CODE ? prevCodeLen : 0;
      if (repeatCodeLen !== newLen) {
        repeat = 0;
        repeatCodeLen = newLen;
      }
      const oldRepeat = repeat;
      if (repeat > 0) {
        repeat -= 2;
        repeat <<= extraBits;
      }
      repeat += br.readBits(extraBits) + 3;
      const repeatDelta = repeat - oldRepeat;
      if (symbol + repeatDelta > numSymbols) {
        throw new BrotliError('invalid code-length repeat count');
      }
      for (let x = 0; x < repeatDelta; x++) codeLengths[symbol + x] = repeatCodeLen;
      symbol += repeatDelta;
      if (repeatCodeLen !== 0) space -= repeatDelta << (15 - repeatCodeLen);
    }
  }
  if (space !== 0) throw new BrotliError('incomplete Huffman code lengths');
  for (; symbol < numSymbols; symbol++) codeLengths[symbol] = 0;
}

/**
 * @param {number} alphabetSize
 * @param {BitReader} br
 * @returns {HuffmanTable}
 */
function readHuffmanCode(alphabetSize, br) {
  const codeLengths = new Uint8Array(alphabetSize);
  const simpleCodeOrSkip = br.readBits(2);

  if (simpleCodeOrSkip === 1) {
    const symbols = new Int32Array(4);
    const numSymbols = br.readBits(2) + 1;
    let maxBitsCounter = alphabetSize - 1;
    let maxBits = 0;
    while (maxBitsCounter) {
      maxBitsCounter >>= 1;
      maxBits++;
    }
    for (let i = 0; i < numSymbols; i++) {
      symbols[i] = br.readBits(maxBits) % alphabetSize;
      codeLengths[symbols[i]] = 2;
    }
    codeLengths[symbols[0]] = 1;
    if (numSymbols === 2) {
      if (symbols[0] === symbols[1]) throw new BrotliError('invalid simple Huffman code');
      codeLengths[symbols[1]] = 1;
    } else if (numSymbols === 3) {
      if (symbols[0] === symbols[1] || symbols[0] === symbols[2] || symbols[1] === symbols[2]) {
        throw new BrotliError('invalid simple Huffman code');
      }
    } else if (numSymbols === 4) {
      if (symbols[0] === symbols[1] || symbols[0] === symbols[2] || symbols[0] === symbols[3] ||
          symbols[1] === symbols[2] || symbols[1] === symbols[3] || symbols[2] === symbols[3]) {
        throw new BrotliError('invalid simple Huffman code');
      }
      if (br.readBits(1)) {
        codeLengths[symbols[2]] = 3;
        codeLengths[symbols[3]] = 3;
      } else {
        codeLengths[symbols[0]] = 2;
      }
    }
  } else {
    const codeLengthCodeLengths = new Uint8Array(18);
    let space = 32;
    let numCodes = 0;
    for (let i = simpleCodeOrSkip; i < 18 && space > 0; i++) {
      const index = br.peekBits(4);
      const [length, value] = CODE_LENGTH_STATIC[index];
      br.skipBits(length);
      const codeLengthIndex = CODE_LENGTH_CODE_ORDER[i];
      codeLengthCodeLengths[codeLengthIndex] = value;
      if (value !== 0) {
        space -= 32 >> value;
        numCodes++;
      }
    }
    if (!(numCodes === 1 || space === 0)) {
      throw new BrotliError('invalid code-length Huffman code');
    }
    readHuffmanCodeLengths(codeLengthCodeLengths, alphabetSize, codeLengths, br);
  }

  return buildHuffmanTable(8, codeLengths);
}

function readBlockLength(table, br) {
  const code = readSymbol(table, br);
  const [offset, nbits] = BLOCK_LENGTH_PREFIX[code];
  return offset + br.readBits(nbits);
}

function decodeBlockType(maxBlockType, tree, ringbuffers, ringbufferOffset, index, br) {
  const typeCode = readSymbol(tree, br);
  const slot = index & 1;
  let blockType;
  if (typeCode === 0) {
    blockType = ringbuffers[ringbufferOffset + slot];
  } else if (typeCode === 1) {
    blockType = ringbuffers[ringbufferOffset + ((index - 1) & 1)] + 1;
  } else {
    blockType = typeCode - 2;
  }
  if (blockType >= maxBlockType) blockType -= maxBlockType;
  ringbuffers[ringbufferOffset + slot] = blockType;
  return { blockType, index: index + 1 };
}

function decodeContextMap(size, br) {
  const numHtrees = decodeVarLenUint8(br) + 1;
  const contextMap = new Uint8Array(size);
  if (numHtrees <= 1) return { numHtrees, contextMap };

  const useRleForZeros = br.readBits(1);
  const maxRunLengthPrefix = useRleForZeros ? br.readBits(4) + 1 : 0;
  const table = readHuffmanCode(numHtrees + maxRunLengthPrefix, br);

  for (let i = 0; i < size;) {
    const code = readSymbol(table, br);
    if (code === 0) {
      contextMap[i++] = 0;
    } else if (code <= maxRunLengthPrefix) {
      let reps = 1 + (1 << code) + br.readBits(code);
      while (--reps) {
        if (i >= size) throw new BrotliError('context map run exceeds its size');
        contextMap[i++] = 0;
      }
    } else {
      const value = code - maxRunLengthPrefix;
      if (value >= numHtrees) throw new BrotliError('invalid context map entry');
      contextMap[i++] = value;
    }
  }
  if (br.readBits(1)) inverseMoveToFront(contextMap);
  return { numHtrees, contextMap };
}

function inverseMoveToFront(values) {
  const mtf = new Uint8Array(256);
  for (let i = 0; i < 256; i++) mtf[i] = i;
  for (let i = 0; i < values.length; i++) {
    const index = values[i];
    values[i] = mtf[index];
    if (index) {
      const value = mtf[index];
      for (let j = index; j > 0; j--) mtf[j] = mtf[j - 1];
      mtf[0] = value;
    }
  }
}

function translateShortCodes(code, distances, distanceIndex) {
  if (code < NUM_DISTANCE_SHORT_CODES) {
    const index = (distanceIndex + DISTANCE_SHORT_CODE_INDEX_OFFSET[code]) & 3;
    return distances[index] + DISTANCE_SHORT_CODE_VALUE_OFFSET[code];
  }
  return code - NUM_DISTANCE_SHORT_CODES + 1;
}

function toUpperCase(dst, index) {
  if (dst[index] < 0xc0) {
    if (dst[index] >= 97 && dst[index] <= 122) dst[index] ^= 32;
    return 1;
  }
  if (dst[index] < 0xe0) {
    dst[index + 1] ^= 32;
    return 2;
  }
  dst[index + 2] ^= 5;
  return 3;
}

function transformDictionaryWord(dst, dstIndex, wordOffset, length, transformIndex) {
  const item = TRANSFORMS[transformIndex];
  const prefix = item.prefix;
  const suffix = item.suffix;
  const code = item.transform;
  let skip = code < OMIT_FIRST_1 ? 0 : code - (OMIT_FIRST_1 - 1);
  if (skip > length) skip = length;

  const start = dstIndex;
  for (let i = 0; i < prefix.length; i++) dst[dstIndex++] = prefix[i];

  wordOffset += skip;
  length -= skip;
  if (code <= 9) length -= code;

  const dictionary = brotliDictionary();
  for (let i = 0; i < length; i++) dst[dstIndex++] = dictionary[wordOffset + i];

  const upperStart = dstIndex - length;
  if (code === UPPERCASE_FIRST) {
    toUpperCase(dst, upperStart);
  } else if (code === UPPERCASE_ALL) {
    let index = upperStart;
    let remaining = length;
    while (remaining > 0) {
      const step = toUpperCase(dst, index);
      index += step;
      remaining -= step;
    }
  }

  for (let i = 0; i < suffix.length; i++) dst[dstIndex++] = suffix[i];
  return dstIndex - start;
}

/** @param {BitReader} br */
function decodeMetaBlockLength(br) {
  const inputEnd = br.readBits(1);
  if (inputEnd && br.readBits(1)) {
    return { length: 0, inputEnd: true, isMetadata: false, isUncompressed: false };
  }

  let sizeNibbles = br.readBits(2) + 4;
  let length = 0;
  let isMetadata = false;
  let isUncompressed = false;

  if (sizeNibbles === 7) {
    isMetadata = true;
    if (br.readBits(1) !== 0) throw new BrotliError('invalid reserved bit in metadata block');
    const sizeBytes = br.readBits(2);
    if (sizeBytes === 0) return { length: 0, inputEnd, isMetadata, isUncompressed };
    for (let i = 0; i < sizeBytes; i++) {
      const nextByte = br.readBits(8);
      if (i + 1 === sizeBytes && sizeBytes > 1 && nextByte === 0) {
        throw new BrotliError('invalid metadata size byte');
      }
      length |= nextByte << (i * 8);
    }
  } else {
    for (let i = 0; i < sizeNibbles; i++) {
      const nextNibble = br.readBits(4);
      if (i + 1 === sizeNibbles && sizeNibbles > 4 && nextNibble === 0) {
        throw new BrotliError('invalid meta-block size nibble');
      }
      length |= nextNibble << (i * 4);
    }
  }

  length++;
  if (!inputEnd && !isMetadata) isUncompressed = br.readBits(1) === 1;
  return { length, inputEnd, isMetadata, isUncompressed };
}

/**
 * Decompress a complete Brotli stream.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @param {number} [expectedSize] optional preallocation and sanity limit
 * @returns {Uint8Array}
 */
export function brotliDecompress(input, expectedSize = 0) {
  const data = toBytes(input);
  const br = new BitReader(data);
  const windowBits = decodeWindowBits(br);
  const maxBackwardDistance = (1 << windowBits) - 16;

  if (expectedSize < 0 || expectedSize > 0x7fffffff) {
    throw new BrotliError(`invalid expected output size ${expectedSize}`);
  }
  let output = new Uint8Array(expectedSize || 65536);
  const fixedOutput = expectedSize > 0;
  let pos = 0;

  const ensure = (needed) => {
    if (needed <= output.length) return;
    if (fixedOutput) throw new BrotliError('Brotli output exceeds the expected size');
    let size = output.length || 1;
    while (size < needed) size *= 2;
    const grown = new Uint8Array(size);
    grown.set(output.subarray(0, pos));
    output = grown;
  };

  const distances = [16, 15, 11, 4];
  let distanceIndex = 0;
  let maxDistance = 0;
  let prevByte1 = 0;
  let prevByte2 = 0;
  let inputEnd = false;

  while (!inputEnd) {
    const meta = decodeMetaBlockLength(br);
    inputEnd = meta.inputEnd;
    let remaining = meta.length;

    if (meta.isMetadata) {
      br.alignToByte();
      ensure(pos);
      for (; remaining > 0; remaining--) br.readBits(8);
      continue;
    }
    if (remaining === 0) continue;

    if (meta.isUncompressed) {
      br.alignToByte();
      ensure(pos + remaining);
      const start = pos;
      for (let i = 0; i < remaining; i++) output[start + i] = br.readBits(8);
      pos += remaining;
      prevByte1 = pos >= 1 ? output[pos - 1] : 0;
      prevByte2 = pos >= 2 ? output[pos - 2] : 0;
      continue;
    }

    const blockLength = [1 << 28, 1 << 28, 1 << 28];
    const blockType = [0, 0, 0];
    const numBlockTypes = [1, 1, 1];
    const blockTypeRing = [0, 1, 0, 1, 0, 1];
    const blockTypeIndex = [0, 0, 0];
    const blockTypeTrees = [null, null, null];
    const blockLengthTrees = [null, null, null];

    for (let i = 0; i < 3; i++) {
      numBlockTypes[i] = decodeVarLenUint8(br) + 1;
      if (numBlockTypes[i] >= 2) {
        blockTypeTrees[i] = readHuffmanCode(numBlockTypes[i] + 2, br);
        blockLengthTrees[i] = readHuffmanCode(NUM_BLOCK_LENGTH_CODES, br);
        blockLength[i] = readBlockLength(blockLengthTrees[i], br);
        blockTypeIndex[i] = 1;
      }
    }

    const distancePostfixBits = br.readBits(2);
    const numDirectDistanceCodes = NUM_DISTANCE_SHORT_CODES + (br.readBits(4) << distancePostfixBits);
    const distancePostfixMask = (1 << distancePostfixBits) - 1;
    const numDistanceCodes = numDirectDistanceCodes + (48 << distancePostfixBits);

    const contextModes = new Uint8Array(numBlockTypes[0]);
    for (let i = 0; i < numBlockTypes[0]; i++) contextModes[i] = br.readBits(2) << 1;

    const literalContext = decodeContextMap(numBlockTypes[0] << LITERAL_CONTEXT_BITS, br);
    const distanceContext = decodeContextMap(numBlockTypes[2] << DISTANCE_CONTEXT_BITS, br);

    const literalTrees = [];
    for (let i = 0; i < literalContext.numHtrees; i++) literalTrees.push(readHuffmanCode(NUM_LITERAL_CODES, br));
    const insertCopyTrees = [];
    for (let i = 0; i < numBlockTypes[1]; i++) insertCopyTrees.push(readHuffmanCode(NUM_INSERT_AND_COPY_CODES, br));
    const distanceTrees = [];
    for (let i = 0; i < distanceContext.numHtrees; i++) distanceTrees.push(readHuffmanCode(numDistanceCodes, br));

    let contextMapSlice = 0;
    let distContextMapSlice = 0;
    let contextMode = contextModes[blockType[0]];
    let contextLookupOffset1 = CONTEXT_LOOKUP_OFFSETS[contextMode];
    let contextLookupOffset2 = CONTEXT_LOOKUP_OFFSETS[contextMode + 1];
    let commandTree = insertCopyTrees[0];

    while (remaining > 0) {
      if (blockLength[1] === 0) {
        const decoded = decodeBlockType(
          numBlockTypes[1], blockTypeTrees[1], blockTypeRing, 2, blockTypeIndex[1], br,
        );
        blockType[1] = decoded.blockType;
        blockTypeIndex[1] = decoded.index;
        blockLength[1] = readBlockLength(blockLengthTrees[1], br);
        commandTree = insertCopyTrees[blockType[1]];
      }
      blockLength[1]--;

      const command = readSymbol(commandTree, br);
      let rangeIndex = command >> 6;
      let distanceCode;
      if (rangeIndex >= 2) {
        rangeIndex -= 2;
        distanceCode = -1;
      } else {
        distanceCode = 0;
      }
      const insertCode = INSERT_RANGE_LUT[rangeIndex] + ((command >> 3) & 7);
      const copyCode = COPY_RANGE_LUT[rangeIndex] + (command & 7);
      const [insertOffset, insertExtra] = INSERT_LENGTH_PREFIX[insertCode];
      const [copyOffset, copyExtra] = COPY_LENGTH_PREFIX[copyCode];
      const insertLength = insertOffset + br.readBits(insertExtra);
      const copyLength = copyOffset + br.readBits(copyExtra);

      prevByte1 = pos >= 1 ? output[pos - 1] : 0;
      prevByte2 = pos >= 2 ? output[pos - 2] : 0;

      for (let j = 0; j < insertLength; j++) {
        if (blockLength[0] === 0) {
          const decoded = decodeBlockType(
            numBlockTypes[0], blockTypeTrees[0], blockTypeRing, 0, blockTypeIndex[0], br,
          );
          blockType[0] = decoded.blockType;
          blockTypeIndex[0] = decoded.index;
          blockLength[0] = readBlockLength(blockLengthTrees[0], br);
          contextMapSlice = blockType[0] << LITERAL_CONTEXT_BITS;
          contextMode = contextModes[blockType[0]];
          contextLookupOffset1 = CONTEXT_LOOKUP_OFFSETS[contextMode];
          contextLookupOffset2 = CONTEXT_LOOKUP_OFFSETS[contextMode + 1];
        }
        const context = CONTEXT_LOOKUP[contextLookupOffset1 + prevByte1] |
          CONTEXT_LOOKUP[contextLookupOffset2 + prevByte2];
        const htreeIndex = literalContext.contextMap[contextMapSlice + context];
        blockLength[0]--;
        prevByte2 = prevByte1;
        prevByte1 = readSymbol(literalTrees[htreeIndex], br);
        ensure(pos + 1);
        output[pos++] = prevByte1;
      }

      remaining -= insertLength;
      if (remaining <= 0) break;

      if (distanceCode < 0) {
        if (blockLength[2] === 0) {
          const decoded = decodeBlockType(
            numBlockTypes[2], blockTypeTrees[2], blockTypeRing, 4, blockTypeIndex[2], br,
          );
          blockType[2] = decoded.blockType;
          blockTypeIndex[2] = decoded.index;
          blockLength[2] = readBlockLength(blockLengthTrees[2], br);
          distContextMapSlice = blockType[2] << DISTANCE_CONTEXT_BITS;
        }
        blockLength[2]--;
        const context = (copyLength > 4 ? 3 : copyLength - 2) & 0xff;
        const htreeIndex = distanceContext.contextMap[distContextMapSlice + context];
        distanceCode = readSymbol(distanceTrees[htreeIndex], br);
        if (distanceCode >= numDirectDistanceCodes) {
          let code = distanceCode - numDirectDistanceCodes;
          const postfix = code & distancePostfixMask;
          code >>= distancePostfixBits;
          const nbits = (code >> 1) + 1;
          const offset = ((2 + (code & 1)) << nbits) - 4;
          distanceCode = numDirectDistanceCodes +
            ((offset + br.readBits(nbits)) << distancePostfixBits) + postfix;
        }
      }

      const distance = translateShortCodes(distanceCode, distances, distanceIndex);
      if (distance < 0) throw new BrotliError('invalid backward distance');

      if (pos < maxBackwardDistance && maxDistance !== maxBackwardDistance) {
        maxDistance = pos;
      } else {
        maxDistance = maxBackwardDistance;
      }

      if (distance > maxDistance) {
        if (copyLength < MIN_DICTIONARY_WORD_LENGTH || copyLength > MAX_DICTIONARY_WORD_LENGTH) {
          throw new BrotliError(
            `invalid dictionary reference (distance ${distance}, length ${copyLength})`,
          );
        }
        const wordId = distance - maxDistance - 1;
        const shift = DICTIONARY_SIZE_BITS_BY_LENGTH[copyLength];
        const wordIndex = wordId & ((1 << shift) - 1);
        const transformIndex = wordId >>> shift;
        if (transformIndex >= NUM_TRANSFORMS) {
          throw new BrotliError(`invalid dictionary transform ${transformIndex}`);
        }
        const wordOffset = DICTIONARY_OFFSETS_BY_LENGTH[copyLength] + wordIndex * copyLength;
        const item = TRANSFORMS[transformIndex];
        let skip = item.transform < OMIT_FIRST_1 ? 0 : item.transform - (OMIT_FIRST_1 - 1);
        if (skip > copyLength) skip = copyLength;
        let wordLength = copyLength - skip;
        if (item.transform <= 9) {
          wordLength -= item.transform;
          if (wordLength < 0) wordLength = 0;
        }
        const transformedLength = item.prefix.length + wordLength + item.suffix.length;
        ensure(pos + transformedLength);
        const length = transformDictionaryWord(output, pos, wordOffset, copyLength, transformIndex);
        pos += length;
        remaining -= length;
        if (remaining < 0) throw new BrotliError('dictionary reference exceeds meta-block');
      } else {
        if (distanceCode > 0) {
          distances[distanceIndex & 3] = distance;
          distanceIndex++;
        }
        if (copyLength > remaining) {
          throw new BrotliError('backward reference exceeds meta-block');
        }
        ensure(pos + copyLength);
        for (let j = 0; j < copyLength; j++) {
          output[pos] = output[pos - distance];
          pos++;
        }
        remaining -= copyLength;
      }

      prevByte1 = pos >= 1 ? output[pos - 1] : 0;
      prevByte2 = pos >= 2 ? output[pos - 2] : 0;
    }
  }

  return output.subarray(0, pos);
}

export default brotliDecompress;

