/**
 * Parsers for the SFNT tables needed to map characters to glyphs and turn
 * glyphs into outlines: `head`, `maxp`, `hhea`, `hmtx`, `loca`, `cmap`,
 * `name`, `OS/2` and `post`.
 *
 * Each parser validates the table length before reading and throws
 * `FontError` on truncated or malformed input.
 */

import {
  FontError,
  readS16,
  readS32,
  readU16,
  readU32,
} from './sfnt.js';

/** @param {string} message @returns {never} */
function fail(message) {
  throw new FontError(message);
}

/** @param {Uint8Array} data */
function fixed(data, offset) {
  const whole = readS16(data, offset);
  const fraction = readU16(data, offset + 2);
  return whole + fraction / 65536;
}

/**
 * @param {Uint8Array} data
 */
export function parseHead(data) {
  if (data.length < 54) fail('head table is truncated');
  return {
    version: fixed(data, 0),
    fontRevision: fixed(data, 4),
    checkSumAdjustment: readU32(data, 8),
    magicNumber: readU32(data, 12),
    flags: readU16(data, 16),
    unitsPerEm: readU16(data, 18),
    created: (readU32(data, 20) * 0x100000000) + readU32(data, 24),
    modified: (readU32(data, 28) * 0x100000000) + readU32(data, 32),
    xMin: readS16(data, 36),
    yMin: readS16(data, 38),
    xMax: readS16(data, 40),
    yMax: readS16(data, 42),
    macStyle: readU16(data, 44),
    lowestRecPPEM: readU16(data, 46),
    fontDirectionHint: readS16(data, 48),
    indexToLocFormat: readS16(data, 50),
    glyphDataFormat: readS16(data, 52),
  };
}

/**
 * @param {Uint8Array} data
 */
export function parseMaxp(data) {
  if (data.length < 6) fail('maxp table is truncated');
  const version = fixed(data, 0);
  const result = { version, numGlyphs: readU16(data, 4) };
  if (data.length >= 32) {
    Object.assign(result, {
      maxPoints: readU16(data, 6),
      maxContours: readU16(data, 8),
      maxCompositePoints: readU16(data, 10),
      maxCompositeContours: readU16(data, 12),
      maxZones: readU16(data, 14),
      maxTwilightPoints: readU16(data, 16),
      maxStorage: readU16(data, 18),
      maxFunctionDefs: readU16(data, 20),
      maxInstructionDefs: readU16(data, 22),
      maxStackElements: readU16(data, 24),
      maxSizeOfInstructions: readU16(data, 26),
      maxComponentElements: readU16(data, 28),
      maxComponentDepth: readU16(data, 30),
    });
  }
  return result;
}

/**
 * @param {Uint8Array} data
 */
export function parseHhea(data) {
  if (data.length < 36) fail('hhea table is truncated');
  return {
    version: fixed(data, 0),
    ascender: readS16(data, 4),
    descender: readS16(data, 6),
    lineGap: readS16(data, 8),
    advanceWidthMax: readU16(data, 10),
    minLeftSideBearing: readS16(data, 12),
    minRightSideBearing: readS16(data, 14),
    xMaxExtent: readS16(data, 16),
    caretSlopeRise: readS16(data, 18),
    caretSlopeRun: readS16(data, 20),
    caretOffset: readS16(data, 22),
    metricDataFormat: readS16(data, 32),
    numberOfHMetrics: readU16(data, 34),
  };
}

/**
 * @param {Uint8Array} data
 * @param {number} numberOfHMetrics
 * @param {number} numGlyphs
 */
export function parseHmtx(data, numberOfHMetrics, numGlyphs) {
  if (numberOfHMetrics < 1 || numberOfHMetrics > numGlyphs) {
    fail(`invalid numberOfHMetrics ${numberOfHMetrics} for ${numGlyphs} glyphs`);
  }
  const required = numberOfHMetrics * 4 + (numGlyphs - numberOfHMetrics) * 2;
  if (data.length < required) fail('hmtx table is truncated');
  const advanceWidth = new Uint16Array(numGlyphs);
  const leftSideBearing = new Int16Array(numGlyphs);
  let offset = 0;
  let lastAdvance = 0;
  for (let glyph = 0; glyph < numGlyphs; glyph++) {
    if (glyph < numberOfHMetrics) {
      lastAdvance = readU16(data, offset);
      advanceWidth[glyph] = lastAdvance;
      leftSideBearing[glyph] = readS16(data, offset + 2);
      offset += 4;
    } else {
      advanceWidth[glyph] = lastAdvance;
      leftSideBearing[glyph] = readS16(data, offset);
      offset += 2;
    }
  }
  return { advanceWidth, leftSideBearing };
}

/**
 * @param {Uint8Array} data
 * @param {number} numGlyphs
 * @param {number} indexToLocFormat
 * @returns {Uint32Array} `numGlyphs + 1` offsets into the `glyf` table
 */
export function parseLoca(data, numGlyphs, indexToLocFormat) {
  const count = numGlyphs + 1;
  const offsets = new Uint32Array(count);
  if (indexToLocFormat === 0) {
    if (data.length < count * 2) fail('loca table is truncated');
    for (let i = 0; i < count; i++) offsets[i] = readU16(data, i * 2) * 2;
  } else if (indexToLocFormat === 1) {
    if (data.length < count * 4) fail('loca table is truncated');
    for (let i = 0; i < count; i++) offsets[i] = readU32(data, i * 4);
  } else {
    fail(`unsupported indexToLocFormat ${indexToLocFormat}`);
  }
  for (let i = 1; i < count; i++) {
    if (offsets[i] < offsets[i - 1]) fail('loca offsets are not monotonic');
  }
  return offsets;
}

/**
 * @typedef {object} CmapTable
 * @property {number} version
 * @property {Array<{platformID:number, encodingID:number, offset:number, format:number}>} records
 * @property {number} platformID
 * @property {number} encodingID
 * @property {number} format
 * @property {(codePoint:number)=>number} lookup
 * @property {()=>Array<{codePoint:number, glyphID:number}>} entries
 * @property {(glyphID:number)=>number} glyphToCodePoint
 */

/**
 * @param {Uint8Array} data
 * @returns {CmapTable}
 */
export function parseCmap(data) {
  if (data.length < 4) fail('cmap table is truncated');
  const version = readU16(data, 0);
  const numTables = readU16(data, 2);
  if (data.length < 4 + numTables * 8) fail('cmap encoding records are truncated');
  /** @type {Array<{platformID:number, encodingID:number, offset:number, format:number}>} */
  const records = [];
  for (let i = 0; i < numTables; i++) {
    const base = 4 + i * 8;
    const platformID = readU16(data, base);
    const encodingID = readU16(data, base + 2);
    const offset = readU32(data, base + 4);
    if (offset + 2 > data.length) fail('cmap subtable offset is out of range');
    records.push({ platformID, encodingID, offset, format: readU16(data, offset) });
  }

  let best = null;
  let bestScore = -1;
  for (const record of records) {
    const score = cmapScore(record);
    if (score > bestScore) {
      const subtable = parseCmapSubtable(data, record.offset);
      if (subtable) {
        best = { record, subtable };
        bestScore = score;
      }
    }
  }
  if (!best) fail('no supported Unicode cmap subtable');
  const { record, subtable } = best;
  let reverse = null;
  return {
    version,
    records,
    platformID: record.platformID,
    encodingID: record.encodingID,
    format: subtable.format,
    lookup: subtable.lookup,
    entries: subtable.entries,
    glyphToCodePoint(glyphID) {
      if (!reverse) {
        reverse = new Map();
        for (const item of subtable.entries()) {
          if (item.glyphID !== 0 && !reverse.has(item.glyphID)) {
            reverse.set(item.glyphID, item.codePoint);
          }
        }
      }
      return reverse.get(glyphID) ?? 0;
    },
  };
}

/** @param {{platformID:number, encodingID:number, format:number}} record */
function cmapScore(record) {
  if (![0, 4, 6, 12, 13].includes(record.format)) return -1;
  if (record.platformID === 3 && record.encodingID === 10) return 100;
  if (record.platformID === 0 && (record.encodingID === 4 || record.encodingID === 6)) return 90;
  if (record.platformID === 3 && record.encodingID === 1) return 80;
  if (record.platformID === 0 && (record.encodingID === 3 || record.encodingID === 2)) return 70;
  if (record.platformID === 3 && record.encodingID === 0) return 60;
  if (record.platformID === 0) return 50;
  return -1;
}

/**
 * @param {Uint8Array} data
 * @param {number} offset
 */
function parseCmapSubtable(data, offset) {
  const format = readU16(data, offset);
  if (format === 0) {
    if (offset + 262 > data.length) fail('cmap format 0 subtable is truncated');
    const glyphs = data.subarray(offset + 6, offset + 262);
    return {
      format,
      lookup(codePoint) {
        return codePoint >= 0 && codePoint < 256 ? glyphs[codePoint] : 0;
      },
      entries() {
        const out = [];
        for (let i = 0; i < 256; i++) {
          if (glyphs[i]) out.push({ codePoint: i, glyphID: glyphs[i] });
        }
        return out;
      },
    };
  }
  if (format === 4) return parseCmap4(data, offset);
  if (format === 6) {
    if (offset + 10 > data.length) fail('cmap format 6 subtable is truncated');
    const firstCode = readU16(data, offset + 6);
    const entryCount = readU16(data, offset + 8);
    if (offset + 10 + entryCount * 2 > data.length) fail('cmap format 6 glyph array is truncated');
    const glyphs = new Uint16Array(entryCount);
    for (let i = 0; i < entryCount; i++) glyphs[i] = readU16(data, offset + 10 + i * 2);
    return {
      format,
      lookup(codePoint) {
        const index = codePoint - firstCode;
        return index >= 0 && index < entryCount ? glyphs[index] : 0;
      },
      entries() {
        const out = [];
        for (let i = 0; i < entryCount; i++) {
          if (glyphs[i]) out.push({ codePoint: firstCode + i, glyphID: glyphs[i] });
        }
        return out;
      },
    };
  }
  if (format === 12 || format === 13) {
    if (offset + 16 > data.length) fail(`cmap format ${format} subtable is truncated`);
    const nGroups = readU32(data, offset + 12);
    if (offset + 16 + nGroups * 12 > data.length) fail(`cmap format ${format} groups are truncated`);
    /** @type {Array<{start:number,end:number,glyph:number}>} */
    const groups = [];
    for (let i = 0; i < nGroups; i++) {
      const base = offset + 16 + i * 12;
      const start = readU32(data, base);
      const end = readU32(data, base + 4);
      const glyph = readU32(data, base + 8);
      if (start > end || end > 0x10ffff) {
        fail(`cmap format ${format} group ${i} has an invalid range`);
      }
      groups.push({ start, end, glyph });
    }
    return {
      format,
      lookup(codePoint) {
        let low = 0;
        let high = groups.length - 1;
        while (low <= high) {
          const mid = (low + high) >> 1;
          const group = groups[mid];
          if (codePoint < group.start) high = mid - 1;
          else if (codePoint > group.end) low = mid + 1;
          else return format === 12 ? group.glyph + (codePoint - group.start) : group.glyph;
        }
        return 0;
      },
      entries() {
        const out = [];
        for (const group of groups) {
          for (let codePoint = group.start; codePoint <= group.end; codePoint++) {
            out.push({
              codePoint,
              glyphID: format === 12 ? group.glyph + (codePoint - group.start) : group.glyph,
            });
          }
        }
        return out;
      },
    };
  }
  return null;
}

/**
 * @param {Uint8Array} data
 * @param {number} offset
 */
function parseCmap4(data, offset) {
  if (offset + 14 > data.length) fail('cmap format 4 subtable is truncated');
  const segCountX2 = readU16(data, offset + 6);
  if ((segCountX2 & 1) !== 0) fail('cmap format 4 has an odd segment count');
  const segCount = segCountX2 / 2;
  if (segCount === 0) fail('cmap format 4 has no segments');
  const endCodesOffset = offset + 14;
  const startCodesOffset = endCodesOffset + segCountX2 + 2;
  const deltaOffset = startCodesOffset + segCountX2;
  const rangeOffsetOffset = deltaOffset + segCountX2;
  const glyphArrayOffset = rangeOffsetOffset + segCountX2;
  if (glyphArrayOffset > data.length) fail('cmap format 4 arrays are truncated');

  /** @type {Uint16Array} */ const endCodes = new Uint16Array(segCount);
  /** @type {Uint16Array} */ const startCodes = new Uint16Array(segCount);
  /** @type {Int16Array} */ const deltas = new Int16Array(segCount);
  /** @type {Uint16Array} */ const rangeOffsets = new Uint16Array(segCount);
  for (let i = 0; i < segCount; i++) {
    endCodes[i] = readU16(data, endCodesOffset + i * 2);
    startCodes[i] = readU16(data, startCodesOffset + i * 2);
    deltas[i] = readS16(data, deltaOffset + i * 2);
    rangeOffsets[i] = readU16(data, rangeOffsetOffset + i * 2);
  }

  function segmentFor(codePoint) {
    let low = 0;
    let high = segCount - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (codePoint > endCodes[mid]) low = mid + 1;
      else high = mid - 1;
    }
    return low < segCount ? low : -1;
  }

  function lookup(codePoint) {
    if (codePoint < 0 || codePoint > 0xffff) return 0;
    const segment = segmentFor(codePoint);
    if (segment < 0 || codePoint < startCodes[segment]) return 0;
    if (rangeOffsets[segment] === 0) return (codePoint + deltas[segment]) & 0xffff;
    const address = rangeOffsetOffset + segment * 2 + rangeOffsets[segment] +
      2 * (codePoint - startCodes[segment]);
    if (address + 2 > data.length) return 0;
    const glyph = readU16(data, address);
    return glyph === 0 ? 0 : (glyph + deltas[segment]) & 0xffff;
  }

  return {
    format: 4,
    lookup,
    entries() {
      const out = [];
      for (let segment = 0; segment < segCount; segment++) {
        const start = startCodes[segment];
        const end = endCodes[segment];
        if (start === 0xffff) continue;
        for (let codePoint = start; codePoint <= end; codePoint++) {
          const glyphID = lookup(codePoint);
          if (glyphID) out.push({ codePoint, glyphID });
        }
      }
      return out;
    },
  };
}

/**
 * Decode one UTF-16BE string from the name table.
 * @param {Uint8Array} data
 * @param {number} offset
 * @param {number} length
 */
function decodeUtf16Be(data, offset, length) {
  let text = '';
  const end = offset + length;
  for (let i = offset; i + 1 < end; i += 2) {
    text += String.fromCharCode(readU16(data, i));
  }
  return text;
}

/** @param {Uint8Array} data @param {number} offset @param {number} length */
function decodeMacRoman(data, offset, length) {
  // MacRoman is ASCII-compatible. The high half is decoded as Latin-1; font
  // naming tables in practice use ASCII or the Unicode platform.
  let text = '';
  for (let i = offset; i < offset + length && i < data.length; i++) {
    text += String.fromCharCode(data[i]);
  }
  return text;
}

/**
 * @param {Uint8Array} data
 */
export function parseName(data) {
  if (data.length < 6) fail('name table is truncated');
  const format = readU16(data, 0);
  const count = readU16(data, 2);
  const stringOffset = readU16(data, 4);
  if (data.length < 6 + count * 12) fail('name records are truncated');
  /** @type {Array<{platformID:number, encodingID:number, languageID:number, nameID:number, value:string}>} */
  const records = [];
  /** @type {Map<number, string[]>} */
  const byName = new Map();
  for (let i = 0; i < count; i++) {
    const base = 6 + i * 12;
    const platformID = readU16(data, base);
    const encodingID = readU16(data, base + 2);
    const languageID = readU16(data, base + 4);
    const nameID = readU16(data, base + 6);
    const length = readU16(data, base + 8);
    const offset = stringOffset + readU16(data, base + 10);
    if (offset + length > data.length) fail('name string extends past end of table');
    const value = platformID === 0 || platformID === 3
      ? decodeUtf16Be(data, offset, length)
      : decodeMacRoman(data, offset, length);
    records.push({ platformID, encodingID, languageID, nameID, value });
    let list = byName.get(nameID);
    if (!list) byName.set(nameID, (list = []));
    list.push(value);
  }
  return {
    format,
    count,
    records,
    byName,
    get(nameID, languageID = 0x0409) {
      const candidates = records.filter((record) => record.nameID === nameID);
      if (candidates.length === 0) return null;
      return (candidates.find((record) => record.languageID === languageID) ??
        candidates.find((record) => record.platformID === 3 && record.languageID === 0x0409) ??
        candidates.find((record) => record.platformID === 0) ??
        candidates[0]).value;
    },
  };
}

/**
 * @param {Uint8Array} data
 */
export function parseOS2(data) {
  if (data.length < 78) fail('OS/2 table is truncated');
  const result = {
    version: readU16(data, 0),
    xAvgCharWidth: readS16(data, 2),
    weightClass: readU16(data, 4),
    widthClass: readU16(data, 6),
    fsType: readU16(data, 8),
    fsSelection: readU16(data, 62),
    firstCharIndex: readU16(data, 64),
    lastCharIndex: readU16(data, 66),
    typoAscender: readS16(data, 68),
    typoDescender: readS16(data, 70),
    typoLineGap: readS16(data, 72),
    winAscent: readU16(data, 74),
    winDescent: readU16(data, 76),
  };
  if (data.length >= 86) {
    result.codePageRange1 = readU32(data, 78);
    result.codePageRange2 = readU32(data, 82);
  }
  if (data.length >= 96) {
    result.xHeight = readS16(data, 86);
    result.capHeight = readS16(data, 88);
    result.defaultChar = readU16(data, 90);
    result.breakChar = readU16(data, 92);
    result.maxContext = readU16(data, 94);
  }
  return result;
}

/**
 * @param {Uint8Array} data
 */
export function parsePost(data) {
  if (data.length < 32) fail('post table is truncated');
  return {
    version: fixed(data, 0),
    italicAngle: fixed(data, 4),
    underlinePosition: readS16(data, 8),
    underlineThickness: readS16(data, 10),
    isFixedPitch: readU32(data, 12),
    minMemType42: readU32(data, 16),
    maxMemType42: readU32(data, 20),
    minMemType1: readU32(data, 24),
    maxMemType1: readU32(data, 28),
  };
}
