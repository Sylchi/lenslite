/**
 * Cellular channel numbers and band plans.
 *
 * Four numbering systems share one idea: a published channel number maps to a
 * carrier frequency through a step and an offset.
 *
 * - GSM ARFCN: 200 kHz steps (2G, including GPRS/EDGE).
 * - UMTS UARFCN: 200 kHz steps (3G).
 * - LTE EARFCN: 100 kHz steps (4G).
 * - NR-ARFCN: the 3GPP global raster at 5/15/60 kHz (5G).
 *
 * The tables are curated but cover the commercial bands. Frequency output is
 * rounded to 1 Hz so callers never see `2140.0000000000005`. Reverse lookups
 * round to the nearest channel on the band's raster and throw when the result
 * is outside the band or when the band is ambiguous.
 */

import { RadioFormatError, RadioRangeError } from '../errors.js';

/** Round a frequency in MHz to one hertz. @param {number} value */
function mhz(value) {
  return Math.round(value * 1e6) / 1e6;
}

/** @param {number} value @param {string} field */
function integer(value, field) {
  if (!Number.isInteger(value)) {
    throw new RadioFormatError(`${field} must be an integer`, { field, value });
  }
  return value;
}

/** @param {number} value @param {string} field */
function frequency(value, field = 'frequency') {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RadioFormatError(`${field} must be a finite number`, { field, value });
  }
  return value;
}

/** @param {number} value @param {number} min @param {number} max @param {string} field */
function inRange(value, min, max, field) {
  if (value < min || value > max) {
    throw new RadioRangeError(`${field} must be between ${min} and ${max}`, { value });
  }
  return value;
}

/**
 * Technology families. EDGE is a 2G data enhancement, while HSPA belongs to
 * the 3G family and LTE/LTE-A to 4G.
 */
export const GENERATIONS = Object.freeze([
  Object.freeze({
    id: '2g',
    name: '2G',
    technologies: Object.freeze(['GSM', 'GPRS', 'EDGE']),
    channelScheme: 'ARFCN',
    module: 'gsmArfcnToFrequency',
  }),
  Object.freeze({
    id: '3g',
    name: '3G',
    technologies: Object.freeze(['UMTS', 'HSPA', 'HSPA+']),
    channelScheme: 'UARFCN',
    module: 'uarfcnToFrequency',
  }),
  Object.freeze({
    id: '4g',
    name: '4G',
    technologies: Object.freeze(['LTE', 'LTE-A', 'LTE-A Pro']),
    channelScheme: 'EARFCN',
    module: 'earfcnToFrequency',
  }),
  Object.freeze({
    id: '5g',
    name: '5G',
    technologies: Object.freeze(['NR', 'NR RedCap', 'NR-Advanced']),
    channelScheme: 'NR-ARFCN',
    module: 'nrArfcnToFrequency',
  }),
]);

/* ------------------------------------------------------------------ GSM */

/**
 * GSM bands. Each segment has the ARFCN that anchors `ulOffset`/`dlOffset`
 * and a fixed 200 kHz step. E-GSM reuses the 890 MHz anchor at ARFCN 1024.
 */
export const GSM_BANDS = Object.freeze([
  Object.freeze({
    id: 'gsm850',
    name: 'GSM 850',
    aliases: Object.freeze(['850']),
    segments: Object.freeze([
      Object.freeze({ min: 128, max: 251, base: 128, ulOffset: 824.2, dlOffset: 869.2 }),
    ]),
    duplex: 45,
  }),
  Object.freeze({
    id: 'gsm900',
    name: 'GSM 900 / E-GSM 900',
    aliases: Object.freeze(['900', 'egsm', 'egsm900', 'p-gsm']),
    segments: Object.freeze([
      Object.freeze({ min: 0, max: 124, base: 0, ulOffset: 890, dlOffset: 935 }),
      Object.freeze({ min: 975, max: 1023, base: 1024, ulOffset: 890, dlOffset: 935 }),
    ]),
    duplex: 45,
  }),
  Object.freeze({
    id: 'dcs1800',
    name: 'DCS 1800',
    aliases: Object.freeze(['1800', 'gsm1800']),
    segments: Object.freeze([
      Object.freeze({ min: 512, max: 885, base: 512, ulOffset: 1710.2, dlOffset: 1805.2 }),
    ]),
    duplex: 95,
  }),
  Object.freeze({
    id: 'pcs1900',
    name: 'PCS 1900',
    aliases: Object.freeze(['1900', 'gsm1900']),
    segments: Object.freeze([
      Object.freeze({ min: 512, max: 810, base: 512, ulOffset: 1850.2, dlOffset: 1930.2 }),
    ]),
    duplex: 80,
  }),
]);

/** @param {string|number} id @param {ReadonlyArray<any>} table */
function findBand(table, id, field = 'band') {
  const key = String(id).toLowerCase().replace(/[\s_-]/g, '');
  for (const band of table) {
    const name = String(band.id).toLowerCase().replace(/[\s_-]/g, '');
    if (name === key) return band;
    const aliases = band.aliases || [];
    if (aliases.some((alias) => String(alias).toLowerCase().replace(/[\s_-]/g, '') === key)) return band;
  }
  throw new RadioFormatError(`unknown ${field}`, { field, value: id });
}

/** @param {any} band @param {number} arfcn */
function gsmSegment(band, arfcn) {
  for (const segment of band.segments) {
    if (arfcn >= segment.min && arfcn <= segment.max) return segment;
  }
  return null;
}

/**
 * Convert a GSM ARFCN to a carrier frequency in MHz.
 * @param {number} arfcn
 * @param {{band?: string|number, direction?: 'ul'|'dl'}} [options]
 * @returns {number}
 */
export function gsmArfcnToFrequency(arfcn, options = {}) {
  integer(arfcn, 'arfcn');
  const direction = options.direction || 'dl';
  if (direction !== 'ul' && direction !== 'dl') {
    throw new RadioFormatError('direction must be "ul" or "dl"', { field: 'direction', value: direction });
  }
  const bands = options.band === undefined ? GSM_BANDS : [findBand(GSM_BANDS, options.band, 'GSM band')];
  const matches = [];
  for (const band of bands) {
    const segment = gsmSegment(band, arfcn);
    if (!segment) continue;
    const anchor = direction === 'ul' ? segment.ulOffset : segment.dlOffset;
    matches.push({ band, value: mhz(anchor + 0.2 * (arfcn - segment.base)) });
  }
  if (matches.length === 0) {
    throw new RadioRangeError('ARFCN is outside every GSM band', { value: arfcn });
  }
  if (matches.length > 1) {
    throw new RadioRangeError('ARFCN is ambiguous; specify a GSM band', { value: arfcn });
  }
  return matches[0].value;
}

/**
 * Convert a GSM carrier frequency to the nearest ARFCN.
 * @param {number} value MHz
 * @param {{band?: string|number, direction?: 'ul'|'dl'}} [options]
 * @returns {number}
 */
export function gsmFrequencyToArfcn(value, options = {}) {
  frequency(value);
  const direction = options.direction || 'dl';
  if (direction !== 'ul' && direction !== 'dl') {
    throw new RadioFormatError('direction must be "ul" or "dl"', { field: 'direction', value: direction });
  }
  const bands = options.band === undefined ? GSM_BANDS : [findBand(GSM_BANDS, options.band, 'GSM band')];
  const matches = [];
  for (const band of bands) {
    for (const segment of band.segments) {
      const anchor = direction === 'ul' ? segment.ulOffset : segment.dlOffset;
      const arfcn = Math.round(segment.base + (value - anchor) / 0.2);
      if (arfcn < segment.min || arfcn > segment.max) continue;
      const expected = anchor + 0.2 * (arfcn - segment.base);
      if (Math.abs(expected - value) <= 0.1) matches.push(arfcn);
    }
  }
  return uniqueChannel(matches, value, 'GSM');
}

/* ----------------------------------------------------------------- UMTS */

/** UMTS FDD/TDD bands (3GPP TS 25.101/25.102). */
export const UMTS_BANDS = Object.freeze([
  umtsFdd(1, 'IMT 2100', 9612, 9888, 0, 10562, 10838, 0, 190),
  umtsFdd(2, 'PCS 1900', 9262, 9538, 0, 9662, 9938, 0, 80),
  umtsFdd(3, 'DCS 1800', 937, 1288, 1525, 1162, 1513, 1575, 95),
  umtsFdd(4, 'AWS-1', 1312, 1513, 1450, 1537, 1738, 1805, 400),
  umtsFdd(5, 'CLR 850', 4132, 4233, 0, 4357, 4458, 0, 45),
  umtsFdd(6, 'UMTS 850 (Japan)', 4162, 4188, 0, 4387, 4413, 0, 45),
  umtsFdd(7, 'IMT-E 2600', 2012, 2338, 2100, 2237, 2563, 2175, 120),
  umtsFdd(8, 'E-GSM 900', 2712, 2863, 340, 2937, 3088, 340, 45),
  umtsFdd(9, 'UMTS 1700 (Japan)', 8762, 8912, 0, 9237, 9387, 0, 95),
  umtsFdd(10, 'Extended AWS', 2887, 3163, 1135, 3112, 3388, 1490, 400),
  umtsFdd(11, 'Lower PDC 1500', 3487, 3562, 733, 3712, 3787, 736, 48),
  umtsFdd(12, 'Lower SMH 700', 3617, 3678, -22, 3842, 3903, -37, 30),
  umtsFdd(13, 'Upper SMH 700', 3792, 3818, 21, 4017, 4043, -55, -31),
  umtsFdd(14, 'Upper SMH 700 (public safety)', 3892, 3918, 12, 4117, 4143, -63, -30),
  umtsFdd(19, 'Upper 800 (Japan)', 312, 363, 770, 712, 763, 735, 45),
  umtsFdd(20, 'Digital Dividend 800', 4287, 4413, -23, 4512, 4638, -109, -41),
  umtsFdd(21, 'Upper PDC 1500', 462, 512, 1358, 862, 912, 1326, 48),
  umtsFdd(22, 'C-Band 3500', 4437, 4813, 2525, 4662, 5038, 2580, 100),
  umtsFdd(25, 'Extended PCS 1900', 4887, 5188, 875, 5112, 5413, 910, 80),
  umtsFdd(26, 'Extended CLR 850', 5537, 5688, -291, 5762, 5913, -291, 45),
  Object.freeze({
    id: 32,
    name: 'L-band 1500 (SDL)',
    mode: 'SDL',
    ul: null,
    dl: Object.freeze({ min: 6617, max: 6813, offset: 131 }),
    duplex: null,
  }),
  umtsTdd(33, 'TD 1900', 9500, 9600),
  umtsTdd(34, 'TD 2000', 10050, 10125),
  umtsTdd(35, 'TD PCS Lower', 9250, 9550),
  umtsTdd(36, 'TD PCS Upper', 9650, 9950),
  umtsTdd(37, 'TD PCS Center Gap', 9550, 9650),
  umtsTdd(38, 'TD 2600', 12850, 13100),
  umtsTdd(39, 'TD 1900+', 9400, 9600),
  umtsTdd(40, 'TD 2300', 11500, 12000),
]);

/** @param {number} id @param {string} name @param {...number} values */
function umtsFdd(id, name, ulMin, ulMax, ulOffset, dlMin, dlMax, dlOffset, duplex) {
  return Object.freeze({
    id,
    name,
    mode: 'FDD',
    ul: Object.freeze({ min: ulMin, max: ulMax, offset: ulOffset }),
    dl: Object.freeze({ min: dlMin, max: dlMax, offset: dlOffset }),
    duplex,
  });
}

/** @param {number} id @param {string} name @param {number} min @param {number} max */
function umtsTdd(id, name, min, max) {
  const range = Object.freeze({ min, max, offset: 0 });
  return Object.freeze({
    id,
    name,
    mode: 'TDD',
    ul: range,
    dl: range,
    duplex: 0,
  });
}

/**
 * Convert a UMTS UARFCN to a carrier frequency in MHz.
 * @param {number} uarfcn
 * @param {{band?: string|number, direction?: 'ul'|'dl'}} [options]
 * @returns {number}
 */
export function uarfcnToFrequency(uarfcn, options = {}) {
  integer(uarfcn, 'uarfcn');
  const direction = options.direction || 'dl';
  if (direction !== 'ul' && direction !== 'dl') {
    throw new RadioFormatError('direction must be "ul" or "dl"', { field: 'direction', value: direction });
  }
  const bands = options.band === undefined ? UMTS_BANDS : [findBand(UMTS_BANDS, options.band, 'UMTS band')];
  const matches = [];
  for (const band of bands) {
    const range = direction === 'ul' ? band.ul : band.dl;
    if (!range) continue;
    if (uarfcn < range.min || uarfcn > range.max) continue;
    matches.push({ band, value: mhz(range.offset + 0.2 * uarfcn) });
  }
  if (matches.length === 0) {
    throw new RadioRangeError('UARFCN is outside the requested UMTS band', { value: uarfcn });
  }
  if (matches.length > 1) {
    throw new RadioRangeError('UARFCN is ambiguous; specify a UMTS band', { value: uarfcn });
  }
  return matches[0].value;
}

/**
 * Convert a UMTS carrier frequency to the nearest UARFCN.
 * @param {number} value MHz
 * @param {{band?: string|number, direction?: 'ul'|'dl'}} [options]
 * @returns {number}
 */
export function frequencyToUarfcn(value, options = {}) {
  frequency(value);
  const direction = options.direction || 'dl';
  if (direction !== 'ul' && direction !== 'dl') {
    throw new RadioFormatError('direction must be "ul" or "dl"', { field: 'direction', value: direction });
  }
  const bands = options.band === undefined ? UMTS_BANDS : [findBand(UMTS_BANDS, options.band, 'UMTS band')];
  const matches = [];
  for (const band of bands) {
    const range = direction === 'ul' ? band.ul : band.dl;
    if (!range) continue;
    const uarfcn = Math.round((value - range.offset) / 0.2);
    if (uarfcn < range.min || uarfcn > range.max) continue;
    const expected = range.offset + 0.2 * uarfcn;
    if (Math.abs(expected - value) <= 0.1) matches.push(uarfcn);
  }
  return uniqueChannel(matches, value, 'UMTS');
}

/* ------------------------------------------------------------------ LTE */

/** LTE bands (3GPP TS 36.101). Frequencies are MHz, EARFCN ranges inclusive. */
export const LTE_BANDS = Object.freeze([
  lteFdd(1, '2100', 0, 599, 2110, 18000, 18599, 1920, 190),
  lteFdd(2, '1900 PCS', 600, 1199, 1930, 18600, 19199, 1850, 80),
  lteFdd(3, '1800+', 1200, 1949, 1805, 19200, 19949, 1710, 95),
  lteFdd(4, 'AWS-1', 1950, 2399, 2110, 19950, 20399, 1710, 400),
  lteFdd(5, '850', 2400, 2649, 869, 20400, 20649, 824, 45),
  lteFdd(6, '850 Japan', 2650, 2749, 875, 20650, 20749, 830, 45),
  lteFdd(7, '2600', 2750, 3449, 2620, 20750, 21449, 2500, 120),
  lteFdd(8, '900 GSM', 3450, 3799, 925, 21450, 21799, 880, 45),
  lteFdd(9, '1800 Japan', 3800, 4149, 1844.9, 21800, 22149, 1749.9, 95),
  lteFdd(10, 'AWS-3', 4150, 4749, 2110, 22150, 22749, 1710, 400),
  lteFdd(11, '1500 Lower', 4750, 4949, 1475.9, 22750, 22949, 1427.9, 48),
  lteFdd(12, '700 a', 5010, 5179, 729, 23010, 23179, 699, 30),
  lteFdd(13, '700 c', 5180, 5279, 746, 23180, 23279, 777, -31),
  lteFdd(14, '700 PS', 5280, 5379, 758, 23280, 23379, 788, -30),
  lteFdd(17, '700 b', 5730, 5849, 734, 23730, 23849, 704, 30),
  lteFdd(18, '800 Lower', 5850, 5999, 860, 23850, 23999, 815, 45),
  lteFdd(19, '800 Upper', 6000, 6149, 875, 24000, 24149, 830, 45),
  lteFdd(20, '800 DD', 6150, 6449, 791, 24150, 24449, 832, -41),
  lteFdd(21, '1500 Upper', 6450, 6599, 1495.9, 24450, 24599, 1447.9, 48),
  lteFdd(22, '3500', 6600, 7399, 3510, 24600, 25399, 3410, 100),
  lteFdd(23, '2000 S-band', 7500, 7699, 2180, 25500, 25699, 2000, 180),
  lteFdd(24, '1600 L-band', 7700, 8039, 1525, 25700, 26039, 1626.5, -101.5),
  lteFdd(25, '1900+', 8040, 8689, 1930, 26040, 26689, 1850, 80),
  lteFdd(26, '850+', 8690, 9039, 859, 26690, 27039, 814, 45),
  lteFdd(27, '800 SMR', 9040, 9209, 852, 27040, 27209, 807, 45),
  lteFdd(28, '700 APT', 9210, 9659, 758, 27210, 27659, 703, 55),
  lteSdl(29, '700 d', 9660, 9769, 717),
  lteFdd(30, '2300 WCS', 9770, 9869, 2350, 27660, 27759, 2305, 45),
  lteFdd(31, '450', 9870, 9919, 462.5, 27760, 27809, 452.5, 10),
  lteSdl(32, '1500 L-band', 9920, 10359, 1452),
  lteTdd(33, 'TD 1900', 36000, 36199, 1900),
  lteTdd(34, 'TD 2000', 36200, 36349, 2010),
  lteTdd(35, 'TD PCS Lower', 36350, 36949, 1850),
  lteTdd(36, 'TD PCS Upper', 36950, 37549, 1930),
  lteTdd(37, 'TD PCS Center Gap', 37550, 37749, 1910),
  lteTdd(38, 'TD 2600', 37750, 38249, 2570),
  lteTdd(39, 'TD 1900+', 38250, 38649, 1880),
  lteTdd(40, 'TD 2300', 38650, 39649, 2300),
  lteTdd(41, 'TD 2600+', 39650, 41589, 2496),
  lteTdd(42, 'TD 3500', 41590, 43589, 3400),
  lteTdd(43, 'TD 3700', 43590, 45589, 3600),
  lteTdd(44, 'TD 700', 45590, 46589, 703),
  lteTdd(45, 'TD 1500', 46590, 46789, 1447),
  lteTdd(46, 'TD Unlicensed', 46790, 54539, 5150),
  lteTdd(47, 'TD V2X', 54540, 55239, 5855),
  lteTdd(48, 'TD 3600', 55240, 56739, 3550),
  lteTdd(49, 'TD 3600r', 56740, 58239, 3550),
  lteTdd(50, 'TD 1500+', 58240, 59089, 1432),
  lteTdd(51, 'TD 1500-', 59090, 59139, 1427),
  lteTdd(52, 'TD 3300', 59140, 60139, 3300),
  lteTdd(53, 'TD 2500', 60140, 60254, 2483.5),
  lteTdd(54, 'TD 1700', 60255, 60304, 1670),
  lteFdd(65, '2100+', 65536, 66435, 2110, 131072, 131971, 1920, 190),
  lteFdd(66, 'AWS', 66436, 67335, 2110, 131972, 132671, 1710, 400),
  lteSdl(67, '700 EU', 67336, 67535, 738),
  lteFdd(68, '700 ME', 67536, 67835, 753, 132672, 132971, 698, 55),
  lteSdl(69, 'DL b38', 67836, 68335, 2570),
  lteFdd(70, 'AWS-4', 68336, 68585, 1995, 132972, 133121, 1695, 300),
  lteFdd(71, '600', 68586, 68935, 617, 133122, 133471, 663, -46),
  lteFdd(72, '450 PMR/PAMR', 68936, 68985, 461, 133472, 133521, 451, 10),
  lteFdd(73, '450 APAC', 68986, 69035, 460, 133522, 133571, 450, 10),
  lteFdd(74, 'L-band', 69036, 69465, 1475, 133572, 134001, 1427, 48),
  lteSdl(75, 'DL b50', 69466, 70315, 1432),
  lteSdl(76, 'DL b51', 70316, 70365, 1427),
  lteFdd(85, '700 a+', 70366, 70545, 728, 134002, 134181, 698, 30),
  lteFdd(87, '410', 70546, 70595, 420, 134182, 134231, 410, 10),
  lteFdd(88, '410+', 70596, 70645, 422, 134232, 134281, 412, 10),
  lteFdd(111, 'HD-1800', 73386, 73485, 1820, 134342, 134441, 1800, 20),
]);

/** @param {number} id @param {string} name @param {...number} values */
function lteFdd(id, name, dlMin, dlMax, dlLow, ulMin, ulMax, ulLow, duplex) {
  return Object.freeze({
    id,
    name,
    mode: 'FDD',
    dl: Object.freeze({ min: dlMin, max: dlMax, low: dlLow }),
    ul: Object.freeze({ min: ulMin, max: ulMax, low: ulLow }),
    duplex,
  });
}

/** @param {number} id @param {string} name @param {number} min @param {number} max @param {number} low */
function lteTdd(id, name, min, max, low) {
  const range = Object.freeze({ min, max, low });
  return Object.freeze({ id, name, mode: 'TDD', dl: range, ul: range, duplex: 0 });
}

/** @param {number} id @param {string} name @param {number} dlMin @param {number} dlMax @param {number} dlLow */
function lteSdl(id, name, dlMin, dlMax, dlLow) {
  return Object.freeze({
    id,
    name,
    mode: 'SDL',
    dl: Object.freeze({ min: dlMin, max: dlMax, low: dlLow }),
    ul: null,
    duplex: null,
  });
}

/**
 * Convert an LTE EARFCN to a carrier frequency in MHz.
 * @param {number} earfcn
 * @param {{band?: string|number, direction?: 'ul'|'dl'}} [options]
 * @returns {number}
 */
export function earfcnToFrequency(earfcn, options = {}) {
  integer(earfcn, 'earfcn');
  const direction = options.direction || 'dl';
  if (direction !== 'ul' && direction !== 'dl') {
    throw new RadioFormatError('direction must be "ul" or "dl"', { field: 'direction', value: direction });
  }
  const bands = options.band === undefined ? LTE_BANDS : [findBand(LTE_BANDS, options.band, 'LTE band')];
  const matches = [];
  for (const band of bands) {
    const range = direction === 'ul' ? band.ul : band.dl;
    if (!range) continue;
    if (earfcn < range.min || earfcn > range.max) continue;
    matches.push({ band, value: mhz(range.low + 0.1 * (earfcn - range.min)) });
  }
  if (matches.length === 0) {
    throw new RadioRangeError('EARFCN is outside the requested LTE band', { value: earfcn });
  }
  if (matches.length > 1) {
    throw new RadioRangeError('EARFCN is ambiguous; specify an LTE band', { value: earfcn });
  }
  return matches[0].value;
}

/**
 * Convert an LTE carrier frequency to the nearest EARFCN.
 * @param {number} value MHz
 * @param {{band?: string|number, direction?: 'ul'|'dl'}} [options]
 * @returns {number}
 */
export function frequencyToEarfcn(value, options = {}) {
  frequency(value);
  const direction = options.direction || 'dl';
  if (direction !== 'ul' && direction !== 'dl') {
    throw new RadioFormatError('direction must be "ul" or "dl"', { field: 'direction', value: direction });
  }
  const bands = options.band === undefined ? LTE_BANDS : [findBand(LTE_BANDS, options.band, 'LTE band')];
  const matches = [];
  for (const band of bands) {
    const range = direction === 'ul' ? band.ul : band.dl;
    if (!range) continue;
    const earfcn = Math.round(range.min + (value - range.low) / 0.1);
    if (earfcn < range.min || earfcn > range.max) continue;
    const expected = range.low + 0.1 * (earfcn - range.min);
    if (Math.abs(expected - value) <= 0.05) matches.push(earfcn);
  }
  return uniqueChannel(matches, value, 'LTE');
}

/* ------------------------------------------------------------------- NR */

/** NR bands (3GPP TS 38.101). Frequency edges are MHz. */
export const NR_BANDS = Object.freeze([
  nrFdd('n1', '2100', 1920, 1980, 2110, 2170, 190),
  nrFdd('n2', '1900 PCS', 1850, 1910, 1930, 1990, 80),
  nrFdd('n3', '1800', 1710, 1785, 1805, 1880, 95),
  nrFdd('n5', '850', 824, 849, 869, 894, 45),
  nrFdd('n7', '2600', 2500, 2570, 2620, 2690, 120),
  nrFdd('n8', '900', 880, 915, 925, 960, 45),
  nrFdd('n12', '700', 699, 716, 729, 746, 30),
  nrFdd('n13', '700', 777, 787, 746, 756, -31),
  nrFdd('n14', '700', 788, 798, 758, 768, -30),
  nrFdd('n18', '850', 815, 830, 860, 875, 45),
  nrFdd('n20', '800', 832, 862, 791, 821, -41),
  nrFdd('n24', '1600', 1626.5, 1660.5, 1525, 1559, -101.5),
  nrFdd('n25', '1900+', 1850, 1915, 1930, 1995, 80),
  nrFdd('n26', '850+', 814, 849, 859, 894, 45),
  nrFdd('n28', '700 APT', 703, 748, 758, 803, 55),
  nrSdl('n29', '700', 717, 728),
  nrFdd('n30', '2300', 2305, 2315, 2350, 2360, 45),
  nrFdd('n31', '450', 452.5, 457.5, 462.5, 467.5, 10),
  nrTdd('n34', '2100', 2010, 2025),
  nrTdd('n38', '2600', 2570, 2620),
  nrTdd('n39', '1900', 1880, 1920),
  nrTdd('n40', '2300', 2300, 2400),
  nrTdd('n41', '2500', 2496, 2690),
  nrTdd('n46', '5200', 5150, 5925),
  nrTdd('n47', '5900', 5855, 5925),
  nrTdd('n48', '3500', 3550, 3700),
  nrTdd('n50', '1500', 1432, 1517),
  nrTdd('n51', '1500', 1427, 1432),
  nrTdd('n53', '2400', 2483.5, 2495),
  nrTdd('n54', '1600', 1670, 1675),
  nrFdd('n65', '2100+', 1920, 2010, 2110, 2200, 190),
  nrFdd('n66', '1700/2100', 1710, 1780, 2110, 2200, 400),
  nrSdl('n67', '700', 738, 758),
  nrFdd('n68', '700', 698, 728, 753, 783, 55),
  nrFdd('n70', '2000', 1695, 1710, 1995, 2020, 300),
  nrFdd('n71', '600', 663, 698, 617, 652, -46),
  nrFdd('n72', '450', 451, 456, 461, 466, 10),
  nrFdd('n74', '1500', 1427, 1470, 1475, 1518, 48),
  nrSdl('n75', '1500', 1432, 1517),
  nrSdl('n76', '1500', 1427, 1432),
  nrTdd('n77', '3700', 3300, 4200),
  nrTdd('n78', '3500', 3300, 3800),
  nrTdd('n79', '4500', 4400, 5000),
  nrSul('n80', '1800', 1710, 1785),
  nrSul('n81', '900', 880, 915),
  nrSul('n82', '800', 832, 862),
  nrSul('n83', '700', 703, 748),
  nrSul('n84', '2100', 1920, 1980),
  nrFdd('n85', '700', 698, 716, 728, 746, 30),
  nrFdd('n87', '410', 410, 415, 420, 425, 10),
  nrFdd('n88', '410+', 412, 417, 422, 427, 10),
  nrTdd('n90', '2500', 2496, 2690),
  nrTdd('n96', '6000', 5925, 7125),
  nrTdd('n104', '6700', 6425, 7125),
  nrTdd('n257', '28 GHz', 26500, 29500),
  nrTdd('n258', '26 GHz', 24250, 27500),
  nrTdd('n259', '41 GHz', 39500, 43500),
  nrTdd('n260', '39 GHz', 37000, 40000),
  nrTdd('n261', '28 GHz', 27500, 28350),
  nrTdd('n262', '47 GHz', 47200, 48200),
  nrTdd('n263', '60 GHz', 57000, 71000),
]);

/** @param {string} id @param {string} name @param {number} ulLo @param {number} ulHi @param {number} dlLo @param {number} dlHi @param {number} duplex */
function nrFdd(id, name, ulLo, ulHi, dlLo, dlHi, duplex) {
  return Object.freeze({ id, name, mode: 'FDD', ul: Object.freeze([ulLo, ulHi]), dl: Object.freeze([dlLo, dlHi]), duplex });
}

/** @param {string} id @param {string} name @param {number} lo @param {number} hi */
function nrTdd(id, name, lo, hi) {
  const range = Object.freeze([lo, hi]);
  return Object.freeze({ id, name, mode: 'TDD', ul: range, dl: range, duplex: 0 });
}

/** @param {string} id @param {string} name @param {number} lo @param {number} hi */
function nrSdl(id, name, lo, hi) {
  return Object.freeze({ id, name, mode: 'SDL', ul: null, dl: Object.freeze([lo, hi]), duplex: null });
}

/** @param {string} id @param {string} name @param {number} lo @param {number} hi */
function nrSul(id, name, lo, hi) {
  return Object.freeze({ id, name, mode: 'SUL', ul: Object.freeze([lo, hi]), dl: null, duplex: null });
}

/**
 * The 3GPP NR global frequency raster. Returns the step and `N_REF-Offs`.
 * @param {number} value MHz
 * @returns {{step: number, fOffset: number, nOffset: number, max: number}}
 */
export function nrRaster(value) {
  frequency(value);
  if (value < 3000) return { step: 0.005, fOffset: 0, nOffset: 0, max: 599999 };
  if (value < 24250) return { step: 0.015, fOffset: 3000, nOffset: 600000, max: 2016666 };
  if (value <= 100000) return { step: 0.06, fOffset: 24250, nOffset: 2016667, max: 3279165 };
  throw new RadioRangeError('NR frequencies stop at 100 GHz', { value });
}

/**
 * Convert an NR-ARFCN to its reference frequency in MHz.
 * @param {number} arfcn
 * @returns {number}
 */
export function nrArfcnToFrequency(arfcn) {
  integer(arfcn, 'arfcn');
  if (arfcn < 0 || arfcn > 3279165) {
    throw new RadioRangeError('NR-ARFCN must be between 0 and 3279165', { value: arfcn });
  }
  if (arfcn <= 599999) return mhz(0.005 * arfcn);
  if (arfcn <= 2016666) return mhz(3000 + 0.015 * (arfcn - 600000));
  return mhz(24250 + 0.06 * (arfcn - 2016667));
}

/**
 * Convert a frequency to the nearest NR-ARFCN on the global raster.
 * @param {number} value MHz
 * @returns {number}
 */
export function nrFrequencyToArfcn(value) {
  frequency(value);
  const raster = nrRaster(value);
  const arfcn = Math.round(raster.nOffset + (value - raster.fOffset) / raster.step);
  if (arfcn < 0 || arfcn > raster.max) {
    throw new RadioRangeError('frequency is outside the NR global raster', { value });
  }
  const expected = nrArfcnToFrequency(arfcn);
  if (Math.abs(expected - value) > raster.step) {
    throw new RadioRangeError('frequency is not on the NR global raster', { value });
  }
  return arfcn;
}

/**
 * Bands that contain a frequency, optionally restricted by direction.
 * @param {number} value MHz
 * @param {{direction?: 'ul'|'dl'}} [options]
 * @returns {ReadonlyArray<any>}
 */
export function nrBandsForFrequency(value, options = {}) {
  frequency(value);
  const direction = options.direction;
  const result = [];
  for (const band of NR_BANDS) {
    if (direction === 'ul') {
      if (band.ul && value >= band.ul[0] && value <= band.ul[1]) result.push(band);
    } else if (direction === 'dl') {
      if (band.dl && value >= band.dl[0] && value <= band.dl[1]) result.push(band);
    } else if (
      (band.ul && value >= band.ul[0] && value <= band.ul[1]) ||
      (band.dl && value >= band.dl[0] && value <= band.dl[1])
    ) {
      result.push(band);
    }
  }
  return result;
}

/**
 * The NR-ARFCN range covered by a band, computed from its frequency edges.
 * @param {string} id
 * @returns {{band: any, ul: {min: number, max: number}|null, dl: {min: number, max: number}|null}}
 */
export function nrBandArfcnRange(id) {
  const band = findBand(NR_BANDS, id, 'NR band');
  const range = (frequencies) => {
    if (!frequencies) return null;
    const low = nrRaster(frequencies[0]);
    const high = nrRaster(frequencies[1]);
    return {
      min: Math.ceil(low.nOffset + (frequencies[0] - low.fOffset) / low.step),
      max: Math.floor(high.nOffset + (frequencies[1] - high.fOffset) / high.step),
    };
  };
  return { band, ul: range(band.ul), dl: range(band.dl) };
}

/**
 * Bands in any technology that contain a frequency. Duplicate NR/LTE/UMTS
 * ranges are expected at shared spectrum; the result keeps every match.
 * @param {number} value MHz
 * @returns {{umts: any[], lte: any[], nr: any[]}}
 */
export function bandsForFrequency(value) {
  frequency(value);
  return {
    umts: UMTS_BANDS.filter((band) => {
      const range = band.dl || band.ul;
      if (!range) return false;
      return value >= range.offset + 0.2 * range.min && value <= range.offset + 0.2 * range.max;
    }),
    lte: LTE_BANDS.filter((band) => {
      if (band.mode === 'TDD') return value >= band.dl.low && value <= band.dl.low + 0.1 * (band.dl.max - band.dl.min);
      return (
        (band.dl && value >= band.dl.low && value <= band.dl.low + 0.1 * (band.dl.max - band.dl.min)) ||
        (band.ul && value >= band.ul.low && value <= band.ul.low + 0.1 * (band.ul.max - band.ul.min))
      );
    }),
    nr: nrBandsForFrequency(value).slice(),
  };
}

/**
 * Resolve a channel match list: zero is a range error, more than one is an
 * ambiguity that the caller must disambiguate with an explicit band.
 * @param {number[]} matches
 * @param {number} value
 * @param {string} technology
 * @returns {number}
 */
function uniqueChannel(matches, value, technology) {
  const unique = [...new Set(matches)];
  if (unique.length === 0) {
    throw new RadioRangeError(`frequency is not on any ${technology} channel raster`, { value });
  }
  if (unique.length > 1) {
    throw new RadioRangeError(`frequency maps to multiple ${technology} channels; specify a band`, { value });
  }
  return unique[0];
}
