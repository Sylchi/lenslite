/**
 * ICC profile parsing and colour transforms.
 *
 * An ICC profile is a binary container: a 128-byte header, a tag table and
 * tagged data. The tags that matter for display profiles are:
 *
 * - `wtpt` / `chad` — the media white point and the chromatic adaptation the
 *   profile was built with;
 * - `rXYZ`/`gXYZ`/`bXYZ` — the RGB primaries in the D50 PCS;
 * - `rTRC`/`gTRC`/`bTRC` — the per-channel tone curves;
 * - `A2B0..2` / `B2A0..2` — device-to-PCS and PCS-to-device LUTs;
 * - `desc`/`mluc`/`cprt` — human-readable text.
 *
 * This module parses all of those, evaluates matrix-shaper profiles exactly,
 * and evaluates the `mft1`/`mft2`/`mAB`/`mBA` LUT forms with multilinear CLUT
 * interpolation. It is read-only: there is no profile writer, no rendering
 * intent engine beyond selecting an `A2B`/`B2A` tag, and no camera/display
 * calibration loop.
 *
 * PCS values are D50 XYZ or ICC-encoded Lab. `iccRgbToXyz()` always returns
 * D50 XYZ; `iccRgbToLinearSrgb()` adapts to D65 and returns sRGB primaries.
 * `primaries.js` leaves out-of-gamut results negative, but the inverse TRC
 * stage here clamps to `[0, 1]` because an ICC device value cannot leave that
 * range.
 */

import { GfxFormatError, GfxRangeError, GfxUnsupportedError } from '../errors.js';
import { adaptXyz, WHITE_POINTS, xyToXyz, xyzToLinearRgb } from './primaries.js';
import { finite, inRange, integer, rgbValue } from './validate.js';

/** ICC header size, before the tag table. */
export const ICC_HEADER_SIZE = 128;

/** Device-class signatures and their meanings. */
export const ICC_DEVICE_CLASSES = {
  scnr: 'input',
  mntr: 'display',
  prtr: 'output',
  link: 'device-link',
  abst: 'abstract',
  nmcl: 'named-colour',
  spac: 'colour-space',
};

/** Rendering-intent values and names. */
export const ICC_RENDERING_INTENTS = [
  'perceptual',
  'relative-colorimetric',
  'saturation',
  'absolute-colorimetric',
];

const PCS_ILLUMINANT = xyToXyz(WHITE_POINTS.d50);

const TAG_TYPES = new Set([
  'XYZ ', 'curv', 'para', 'desc', 'text', 'mluc', 'sf32', 'mft1', 'mft2',
  'mAB ', 'mBA ', 'sig ', 'data', 'dtim', 'ui32', 'ui16', 'ui8 ',
]);

/**
 * Parse an ICC profile from bytes.
 * @param {Uint8Array|ArrayBuffer|number[]} input
 * @returns {object} profile
 */
export function parseIccProfile(input) {
  const bytes = toBytes(input);
  if (bytes.length < ICC_HEADER_SIZE + 4) {
    throw new GfxFormatError('ICC profile is shorter than its header', {
      field: 'bytes', value: bytes.length,
    });
  }
  const size = readU32(bytes, 0);
  if (size < ICC_HEADER_SIZE + 4 || size > bytes.length) {
    throw new GfxFormatError('ICC header size is invalid', { field: 'size', value: size });
  }
  if (readSignature(bytes, 36) !== 'acsp') {
    throw new GfxFormatError('missing acsp signature', {
      field: 'signature', value: readSignature(bytes, 36),
    });
  }
  const tagCount = readU32(bytes, 128);
  if (tagCount > 4096) {
    throw new GfxRangeError('ICC tag count is implausible', {
      field: 'tagCount', value: tagCount,
    });
  }
  const tableEnd = 132 + tagCount * 12;
  if (tableEnd > size) {
    throw new GfxFormatError('ICC tag table runs past the profile size', {
      field: 'tagCount', value: tagCount,
    });
  }

  const header = {
    size,
    cmm: readSignature(bytes, 4),
    version: {
      major: bytes[8],
      minor: bcd(bytes[9]),
      bugfix: bcd(bytes[10]),
    },
    deviceClass: readSignature(bytes, 12),
    deviceClassName: ICC_DEVICE_CLASSES[readSignature(bytes, 12)] ?? 'unknown',
    colorSpace: readSignature(bytes, 16),
    pcs: readSignature(bytes, 20),
    dateTime: {
      year: readU16(bytes, 24),
      month: readU16(bytes, 26),
      day: readU16(bytes, 28),
      hours: readU16(bytes, 30),
      minutes: readU16(bytes, 32),
      seconds: readU16(bytes, 34),
    },
    platform: readSignature(bytes, 40),
    flags: {
      raw: readU32(bytes, 44),
      embedded: (readU32(bytes, 44) & 1) === 1,
      dependent: (readU32(bytes, 44) & 2) === 2,
    },
    manufacturer: readSignature(bytes, 48),
    model: readSignature(bytes, 52),
    attributes: [readU32(bytes, 56), readU32(bytes, 60)],
    renderingIntent: readU32(bytes, 64),
    renderingIntentName: ICC_RENDERING_INTENTS[readU32(bytes, 64)] ?? 'unknown',
    illuminant: {
      x: readS15(bytes, 68),
      y: readS15(bytes, 72),
      z: readS15(bytes, 76),
    },
    creator: readSignature(bytes, 80),
    profileId: hex(bytes.subarray(84, 100)),
  };
  header.version.string = `${header.version.major}.${header.version.minor}.${header.version.bugfix}`;

  /** @type {Record<string, object>} */
  const tags = {};
  const tagList = [];
  for (let index = 0; index < tagCount; index += 1) {
    const entry = 132 + index * 12;
    const signature = readSignature(bytes, entry);
    const offset = readU32(bytes, entry + 4);
    const length = readU32(bytes, entry + 8);
    if (offset < tableEnd || offset + length > size || length < 8) {
      throw new GfxFormatError(`tag ${signature} points outside the profile`, {
        field: signature, value: { offset, length, size },
      });
    }
    const type = readSignature(bytes, offset);
    const tag = {
      signature,
      type: TAG_TYPES.has(type) ? type : 'raw',
      rawType: type,
      offset,
      size: length,
      value: decodeTag(bytes, offset, length, type, signature),
    };
    tags[signature] = tag;
    tagList.push({ signature, type: tag.type, offset, size: length });
  }

  return { header, tags, tagList, data: bytes };
}

/**
 * Look up a tag by its four-character signature.
 * @param {object} profile
 * @param {string} signature
 * @returns {object|null}
 */
export function iccTag(profile, signature) {
  if (!profile || typeof profile !== 'object' || !profile.tags) {
    throw new GfxFormatError('profile must come from parseIccProfile()', {
      field: 'profile', value: profile,
    });
  }
  return profile.tags[signature] ?? null;
}

/**
 * Human-readable summary: description, copyright, version, spaces and tags.
 * @param {object} profile
 * @returns {object}
 */
export function iccProfileSummary(profile) {
  const description = textOf(iccTag(profile, 'desc')) ?? textOf(iccTag(profile, 'mluc')) ?? null;
  const copyright = textOf(iccTag(profile, 'cprt')) ?? null;
  return {
    version: profile.header.version.string,
    deviceClass: profile.header.deviceClass,
    deviceClassName: profile.header.deviceClassName,
    colorSpace: profile.header.colorSpace,
    pcs: profile.header.pcs,
    renderingIntent: profile.header.renderingIntentName,
    description,
    copyright,
    whitePoint: profile.header.illuminant,
    matrixShaper: Boolean(matrixShaper(profile)),
    tags: Object.keys(profile.tags),
  };
}

/**
 * Evaluate an ICC curve at an encoded value in `[0, 1]`.
 * @param {object} curve
 * @param {number} value
 * @returns {number}
 */
export function iccCurveEvaluate(curve, value) {
  const x = inRange(value, 0, 1, 'value');
  if (!curve || typeof curve !== 'object') {
    throw new GfxFormatError('curve must be a parsed ICC curve', { field: 'curve', value: curve });
  }
  let result;
  if (curve.kind === 'curve') {
    if (curve.table) {
      const position = x * (curve.table.length - 1);
      const low = Math.floor(position);
      const high = Math.min(curve.table.length - 1, low + 1);
      const fraction = position - low;
      result = curve.table[low] * (1 - fraction) + curve.table[high] * fraction;
    } else {
      result = x ** curve.gamma;
    }
  } else if (curve.kind === 'parametric') {
    result = parametric(curve, x);
  } else {
    throw new GfxFormatError(`unsupported curve kind "${curve.kind}"`, {
      field: 'curve.kind', value: curve.kind,
    });
  }
  return clamp01(result);
}

/**
 * Inverse of `iccCurveEvaluate`. Gamma curves invert analytically; tables and
 * general parametric curves use a monotone bisection.
 * @param {object} curve
 * @param {number} value
 * @returns {number}
 */
export function iccCurveInverse(curve, value) {
  const y = inRange(value, 0, 1, 'value');
  if (curve.kind === 'curve' && !curve.table) {
    return curve.gamma === 1 ? y : y ** (1 / curve.gamma);
  }
  if (curve.kind === 'parametric' && curve.functionType === 0) {
    const gamma = curve.params[0];
    return gamma === 1 ? y : y ** (1 / gamma);
  }
  let low = 0;
  let high = 1;
  if (y <= iccCurveEvaluate(curve, 0)) return 0;
  if (y >= iccCurveEvaluate(curve, 1)) return 1;
  for (let step = 0; step < 60; step += 1) {
    const middle = (low + high) / 2;
    if (iccCurveEvaluate(curve, middle) < y) low = middle;
    else high = middle;
  }
  return (low + high) / 2;
}

/**
 * Evaluate a parsed LUT tag value (`lut8`, `lut16`, `lutAtoB` or `lutBtoA`).
 * @param {object} lut tag value from `iccTag(profile, 'A2B0').value`
 * @param {number[]} input device or PCS values in `[0, 1]`
 * @returns {number[]} PCS or device values in `[0, 1]`
 */
export function iccLutEvaluate(lut, input) {
  if (!lut || typeof lut !== 'object') {
    throw new GfxFormatError('lut must be a parsed LUT tag value', { field: 'lut', value: lut });
  }
  const values = inputValues(input, lut.inputChannels);
  if (lut.kind === 'lut8' || lut.kind === 'lut16') {
    let current = values.map((value, channel) => tableLookup(lut.inputTables[channel], value));
    if (lut.inputChannels === 3) current = applyMatrix(lut.matrix, current, [0, 0, 0]);
    current = sampleClut(
      lut.clut,
      new Array(lut.inputChannels).fill(lut.gridPoints),
      lut.inputChannels,
      lut.outputChannels,
      current,
    );
    current = current.map((value, channel) => tableLookup(lut.outputTables[channel], value));
    return current.map(clamp01);
  }
  if (lut.kind === 'lutAtoB' || lut.kind === 'lutBtoA') {
    let current = values;
    if (lut.kind === 'lutAtoB') {
      current = applyCurves(lut.aCurves, current);
      current = applyOptionalClut(lut, current);
      current = applyCurves(lut.mCurves, current);
      current = applyOptionalMatrix(lut, current);
      current = applyCurves(lut.bCurves, current);
    } else {
      current = applyCurves(lut.bCurves, current);
      current = applyOptionalMatrix(lut, current);
      current = applyCurves(lut.mCurves, current);
      current = applyOptionalClut(lut, current);
      current = applyCurves(lut.aCurves, current);
    }
    return current.map(clamp01);
  }
  throw new GfxUnsupportedError(`unsupported LUT kind "${lut.kind}"`, {
    field: 'lut.kind', value: lut.kind,
  });
}

/**
 * Device RGB to D50 PCS XYZ.
 * @param {object} profile
 * @param {{r: number, g: number, b: number}|number[]} rgb `[0, 1]`
 * @param {{intent?: number}} [options]
 * @returns {{x: number, y: number, z: number}}
 */
export function iccRgbToXyz(profile, rgb, options = {}) {
  const value = rgbValue(rgb);
  if (profile.header.colorSpace !== 'RGB ') {
    throw new GfxUnsupportedError(
      `profile colour space is "${profile.header.colorSpace}", not RGB`,
      { field: 'colorSpace', value: profile.header.colorSpace },
    );
  }
  const shaper = matrixShaper(profile);
  if (shaper) {
    requireXyzPcs(profile);
    const linear = [
      iccCurveEvaluate(shaper.curves[0], value.r),
      iccCurveEvaluate(shaper.curves[1], value.g),
      iccCurveEvaluate(shaper.curves[2], value.b),
    ];
    const [x, y, z] = applyMatrix(shaper.matrix, linear, [0, 0, 0]);
    return { x, y, z };
  }
  const signature = pickLut(profile, 'A2B', options.intent);
  if (!signature) {
    throw new GfxUnsupportedError('profile has no matrix-shaper or A2B LUT', {
      field: 'profile', value: profile.header.profileId,
    });
  }
  const pcs = iccLutEvaluate(profile.tags[signature].value, [value.r, value.g, value.b]);
  return pcsToXyz(profile, pcs);
}

/**
 * D50 PCS XYZ to device RGB. Out-of-gamut results may be negative.
 * @param {object} profile
 * @param {{x: number, y: number, z: number}} xyz
 * @param {{intent?: number}} [options]
 * @returns {{r: number, g: number, b: number}}
 */
export function iccXyzToRgb(profile, xyz, options = {}) {
  const value = xyzValue(xyz);
  if (profile.header.colorSpace !== 'RGB ') {
    throw new GfxUnsupportedError(
      `profile colour space is "${profile.header.colorSpace}", not RGB`,
      { field: 'colorSpace', value: profile.header.colorSpace },
    );
  }
  const shaper = matrixShaper(profile);
  if (shaper) {
    requireXyzPcs(profile);
    const linear = applyMatrix(invert3(shaper.matrix), [value.x, value.y, value.z], [0, 0, 0]);
    return {
      r: iccCurveInverse(shaper.curves[0], clamp01(linear[0])),
      g: iccCurveInverse(shaper.curves[1], clamp01(linear[1])),
      b: iccCurveInverse(shaper.curves[2], clamp01(linear[2])),
    };
  }
  const signature = pickLut(profile, 'B2A', options.intent);
  if (!signature) {
    throw new GfxUnsupportedError('profile has no matrix-shaper or B2A LUT', {
      field: 'profile', value: profile.header.profileId,
    });
  }
  const pcs = xyzToPcs(profile, value);
  const device = iccLutEvaluate(profile.tags[signature].value, pcs);
  return { r: device[0], g: device[1], b: device[2] };
}

/**
 * Convert RGB from one ICC profile to another through the D50 PCS.
 * @param {object} source
 * @param {object} target
 * @param {{r: number, g: number, b: number}|number[]} rgb
 * @returns {{r: number, g: number, b: number}}
 */
export function iccRgbToRgb(source, target, rgb) {
  return iccXyzToRgb(target, iccRgbToXyz(source, rgb));
}

/**
 * Convert device RGB to linear sRGB (D65, sRGB primaries).
 *
 * This is the convenience a display pipeline wants when the source profile is
 * Display-P3 or Adobe RGB and the compositor works in sRGB. It adapts the D50
 * PCS to D65 with Bradford.
 * @param {object} profile
 * @param {{r: number, g: number, b: number}|number[]} rgb
 * @returns {{r: number, g: number, b: number}}
 */
export function iccRgbToLinearSrgb(profile, rgb) {
  const xyz = iccRgbToXyz(profile, rgb);
  const d65 = adaptXyz(xyz, 'd50', 'd65', 'bradford');
  return xyzToLinearRgb(d65, 'srgb');
}

// ---------------------------------------------------------------------------
// Decoding

/** @param {Uint8Array} bytes @param {number} offset @param {number} size */
function decodeTag(bytes, offset, size, type, signature) {
  const end = offset + size;
  switch (type) {
    case 'XYZ ': return decodeXyz(bytes, offset, end);
    case 'curv': return decodeCurve(bytes, offset, end);
    case 'para': return decodeParametric(bytes, offset, end);
    case 'desc': return decodeDescription(bytes, offset, end);
    case 'text': return decodeText(bytes, offset, end);
    case 'mluc': return decodeMluc(bytes, offset, end);
    case 'sf32': return decodeSf32(bytes, offset, end);
    case 'mft1': return decodeLut8(bytes, offset, end);
    case 'mft2': return decodeLut16(bytes, offset, end);
    case 'mAB ': return decodeLutAtoB(bytes, offset, end);
    case 'mBA ': return decodeLutBtoA(bytes, offset, end);
    case 'sig ': return { kind: 'signature', value: readSignature(bytes, offset + 8) };
    case 'ui32': return { kind: 'uint32', value: readU32(bytes, offset + 8) };
    case 'ui16': return { kind: 'uint16', value: readU16(bytes, offset + 8) };
    case 'ui8 ': return { kind: 'uint8', value: bytes[offset + 8] };
    case 'data':
    case 'dtim':
      return { kind: 'raw', bytes: bytes.slice(offset + 8, end) };
    default:
      return { kind: 'raw', type, bytes: bytes.slice(offset, end), signature };
  }
}

function decodeXyz(bytes, offset, end) {
  const count = Math.floor((end - offset - 8) / 12);
  if (count < 1) throw new GfxFormatError('XYZ tag has no values', { field: 'XYZ', value: count });
  const values = [];
  for (let index = 0; index < count; index += 1) {
    const base = offset + 8 + index * 12;
    values.push({ x: readS15(bytes, base), y: readS15(bytes, base + 4), z: readS15(bytes, base + 8) });
  }
  return { kind: 'xyz', values, x: values[0].x, y: values[0].y, z: values[0].z };
}

function decodeCurve(bytes, offset, end) {
  const count = readU32(bytes, offset + 8);
  if (count === 0) return { kind: 'curve', gamma: 1, table: null };
  if (count === 1) return { kind: 'curve', gamma: readU16(bytes, offset + 12) / 256, table: null };
  if (offset + 12 + count * 2 > end) {
    throw new GfxFormatError('curve table runs past the tag', { field: 'curv', value: count });
  }
  const table = new Array(count);
  for (let index = 0; index < count; index += 1) {
    table[index] = readU16(bytes, offset + 12 + index * 2) / 65535;
  }
  return { kind: 'curve', gamma: 1, table };
}

const PARAM_COUNTS = [1, 3, 4, 5, 7];

function decodeParametric(bytes, offset, end) {
  const functionType = readU16(bytes, offset + 8);
  if (functionType > 4) {
    throw new GfxUnsupportedError(`unknown parametric curve type ${functionType}`, {
      field: 'functionType', value: functionType,
    });
  }
  const count = PARAM_COUNTS[functionType];
  if (offset + 12 + count * 4 > end) {
    throw new GfxFormatError('parametric curve is truncated', {
      field: 'para', value: functionType,
    });
  }
  const params = [];
  for (let index = 0; index < count; index += 1) {
    params.push(readS15(bytes, offset + 12 + index * 4));
  }
  return { kind: 'parametric', functionType, params };
}

function decodeDescription(bytes, offset, end) {
  const asciiCount = readU32(bytes, offset + 8);
  let cursor = offset + 12;
  let ascii = '';
  if (asciiCount > 0 && cursor + asciiCount <= end) {
    ascii = latin1(bytes, cursor, cursor + asciiCount).replace(/\0+$/, '');
  }
  cursor += asciiCount;
  let unicode = '';
  let scriptCode = 0;
  if (cursor + 8 <= end) {
    cursor += 4; // Unicode language code
    const unicodeCount = readU32(bytes, cursor);
    cursor += 4;
    if (unicodeCount > 0 && cursor + unicodeCount * 2 <= end) {
      unicode = utf16be(bytes, cursor, unicodeCount);
      cursor += unicodeCount * 2;
    }
  }
  if (cursor + 3 <= end) {
    scriptCode = readU16(bytes, cursor);
  }
  return { kind: 'text', text: ascii || unicode, ascii, unicode, scriptCode };
}

function decodeText(bytes, offset, end) {
  return { kind: 'text', text: latin1(bytes, offset + 8, end).replace(/\0+$/, '') };
}

function decodeMluc(bytes, offset, end) {
  const count = readU32(bytes, offset + 8);
  const recordSize = readU32(bytes, offset + 12);
  if (recordSize < 12 || offset + 16 + count * recordSize > end) {
    throw new GfxFormatError('mluc record table is invalid', {
      field: 'mluc', value: { count, recordSize },
    });
  }
  const records = [];
  for (let index = 0; index < count; index += 1) {
    const base = offset + 16 + index * recordSize;
    const language = readU16(bytes, base);
    const country = readU16(bytes, base + 2);
    const length = readU32(bytes, base + 4);
    const stringOffset = readU32(bytes, base + 8);
    if (offset + stringOffset + length > end) {
      throw new GfxFormatError('mluc string runs past the tag', {
        field: 'mluc', value: { language, country, length },
      });
    }
    records.push({
      language,
      country,
      text: utf16be(bytes, offset + stringOffset, length / 2),
    });
  }
  return { kind: 'mluc', records };
}

function decodeSf32(bytes, offset, end) {
  const count = Math.floor((end - offset - 8) / 4);
  const values = [];
  for (let index = 0; index < count; index += 1) {
    values.push(readS15(bytes, offset + 8 + index * 4));
  }
  return { kind: 'matrix', values };
}

function decodeLut8(bytes, offset, end) {
  const inputChannels = bytes[offset + 8];
  const outputChannels = bytes[offset + 9];
  const gridPoints = bytes[offset + 10];
  const dataStart = offset + 48;
  const inputLength = inputChannels * 256;
  const clutLength = gridPoints ** inputChannels * outputChannels;
  const outputLength = outputChannels * 256;
  if (dataStart + inputLength + clutLength + outputLength > end) {
    throw new GfxFormatError('lut8 tables run past the tag', { field: 'mft1', value: end });
  }
  let cursor = dataStart;
  const inputTables = [];
  for (let channel = 0; channel < inputChannels; channel += 1) {
    inputTables.push(Array.from(bytes.subarray(cursor, cursor + 256), (value) => value / 255));
    cursor += 256;
  }
  const clut = Array.from(bytes.subarray(cursor, cursor + clutLength), (value) => value / 255);
  cursor += clutLength;
  const outputTables = [];
  for (let channel = 0; channel < outputChannels; channel += 1) {
    outputTables.push(Array.from(bytes.subarray(cursor, cursor + 256), (value) => value / 255));
    cursor += 256;
  }
  return {
    kind: 'lut8',
    inputChannels,
    outputChannels,
    gridPoints,
    matrix: readS15Matrix(bytes, offset + 12, 9),
    inputTables,
    clut,
    outputTables,
  };
}

function decodeLut16(bytes, offset, end) {
  const inputChannels = bytes[offset + 8];
  const outputChannels = bytes[offset + 9];
  const gridPoints = bytes[offset + 10];
  const inputEntries = readU16(bytes, offset + 48);
  const outputEntries = readU16(bytes, offset + 50);
  const dataStart = offset + 52;
  const clutLength = gridPoints ** inputChannels * outputChannels;
  const inputLength = inputChannels * inputEntries;
  const outputLength = outputChannels * outputEntries;
  if (dataStart + (inputLength + clutLength + outputLength) * 2 > end) {
    throw new GfxFormatError('lut16 tables run past the tag', { field: 'mft2', value: end });
  }
  let cursor = dataStart;
  const inputTables = [];
  for (let channel = 0; channel < inputChannels; channel += 1) {
    inputTables.push(readU16Table(bytes, cursor, inputEntries));
    cursor += inputEntries * 2;
  }
  const clut = new Array(clutLength);
  for (let index = 0; index < clutLength; index += 1) {
    clut[index] = readU16(bytes, cursor) / 65535;
    cursor += 2;
  }
  const outputTables = [];
  for (let channel = 0; channel < outputChannels; channel += 1) {
    outputTables.push(readU16Table(bytes, cursor, outputEntries));
    cursor += outputEntries * 2;
  }
  return {
    kind: 'lut16',
    inputChannels,
    outputChannels,
    gridPoints,
    matrix: readS15Matrix(bytes, offset + 12, 9),
    inputTables,
    clut,
    outputTables,
  };
}

function decodeLutAtoB(bytes, offset, end) {
  return decodeCurveLut(bytes, offset, end, 'lutAtoB');
}

function decodeLutBtoA(bytes, offset, end) {
  return decodeCurveLut(bytes, offset, end, 'lutBtoA');
}

function decodeCurveLut(bytes, offset, end, kind) {
  const inputChannels = bytes[offset + 8];
  const outputChannels = bytes[offset + 9];
  const offsetB = readU32(bytes, offset + 12);
  const offsetMatrix = readU32(bytes, offset + 16);
  const offsetM = readU32(bytes, offset + 20);
  const offsetClut = readU32(bytes, offset + 24);
  const offsetA = readU32(bytes, offset + 28);
  const aCurves = readCurveSet(
    bytes,
    offset,
    end,
    offsetA,
    kind === 'lutAtoB' ? inputChannels : outputChannels,
  );
  const bCurves = readCurveSet(
    bytes,
    offset,
    end,
    offsetB,
    kind === 'lutAtoB' ? outputChannels : inputChannels,
  );
  const mCurves = readCurveSet(
    bytes,
    offset,
    end,
    offsetM,
    kind === 'lutAtoB' ? outputChannels : inputChannels,
  );
  const matrix = offsetMatrix
    ? readS15Matrix(bytes, offset + offsetMatrix, 12)
    : null;
  const clut = offsetClut ? readClut(bytes, offset + offsetClut, end, inputChannels, outputChannels) : null;
  return {
    kind, inputChannels, outputChannels, aCurves, bCurves, mCurves, matrix, clut,
  };
}

function readCurveSet(bytes, tagOffset, end, relativeOffset, expected) {
  if (!relativeOffset) return null;
  const base = tagOffset + relativeOffset;
  if (base + 4 > end) {
    throw new GfxFormatError('curve set offset runs past the tag', {
      field: 'curveSet', value: relativeOffset,
    });
  }
  const count = readU32(bytes, base);
  if (count !== expected) {
    throw new GfxFormatError(`curve set has ${count} curves, expected ${expected}`, {
      field: 'curveSet', value: { count, expected },
    });
  }
  if (base + 4 + count * 4 > end) {
    throw new GfxFormatError('curve set offsets run past the tag', {
      field: 'curveSet', value: count,
    });
  }
  const curves = [];
  for (let index = 0; index < count; index += 1) {
    const curveOffset = readU32(bytes, base + 4 + index * 4);
    curves.push(decodeCurveAt(bytes, tagOffset + curveOffset, end));
  }
  return curves;
}

function decodeCurveAt(bytes, offset, end) {
  const type = readSignature(bytes, offset);
  if (type === 'curv') return decodeCurve(bytes, offset, end);
  if (type === 'para') return decodeParametric(bytes, offset, end);
  throw new GfxUnsupportedError(`unsupported curve type "${type}" in curve set`, {
    field: 'curve', value: type,
  });
}

function readClut(bytes, offset, end, inputChannels, outputChannels) {
  if (offset + inputChannels + 1 > end) {
    throw new GfxFormatError('CLUT header runs past the tag', { field: 'clut', value: offset });
  }
  const gridPoints = Array.from(bytes.subarray(offset, offset + inputChannels));
  const precision = bytes[offset + inputChannels];
  if (precision !== 1 && precision !== 2) {
    throw new GfxFormatError('CLUT precision must be 1 or 2 bytes', {
      field: 'precision', value: precision,
    });
  }
  const count = gridPoints.reduce((product, value) => product * value, 1) * outputChannels;
  const dataStart = offset + inputChannels + 1;
  const byteLength = count * precision;
  if (dataStart + byteLength > end) {
    throw new GfxFormatError('CLUT data runs past the tag', {
      field: 'clut', value: { count, precision },
    });
  }
  const data = new Array(count);
  const scale = precision === 1 ? 255 : 65535;
  for (let index = 0; index < count; index += 1) {
    data[index] = precision === 1
      ? bytes[dataStart + index] / scale
      : readU16(bytes, dataStart + index * 2) / scale;
  }
  return { gridPoints, precision, data };
}

// ---------------------------------------------------------------------------
// Evaluation helpers

function matrixShaper(profile) {
  const red = profile.tags.rXYZ?.value;
  const green = profile.tags.gXYZ?.value;
  const blue = profile.tags.bXYZ?.value;
  const redCurve = profile.tags.rTRC?.value;
  const greenCurve = profile.tags.gTRC?.value;
  const blueCurve = profile.tags.bTRC?.value;
  if (!red || !green || !blue || !redCurve || !greenCurve || !blueCurve) return null;
  return {
    matrix: [red.x, green.x, blue.x, red.y, green.y, blue.y, red.z, green.z, blue.z],
    curves: [redCurve, greenCurve, blueCurve],
  };
}

function pickLut(profile, prefix, intent = 0) {
  const normalized = intentValue(intent);
  if (normalized === 3) {
    throw new GfxUnsupportedError(
      'absolute-colorimetric intent needs a media white point; only 0-2 are implemented',
      { field: 'intent', value: intent },
    );
  }
  const preferred = `${prefix}${normalized}`;
  if (profile.tags[preferred]) return preferred;
  for (const fallback of [`${prefix}0`, `${prefix}1`, `${prefix}2`]) {
    if (profile.tags[fallback]) return fallback;
  }
  return null;
}

/** @param {unknown} intent @returns {number} */
function intentValue(intent) {
  if (typeof intent === 'string') {
    const index = ICC_RENDERING_INTENTS.indexOf(intent.trim().toLowerCase());
    if (index < 0) {
      throw new GfxFormatError(`unknown rendering intent "${intent}"`, {
        field: 'intent', value: intent,
      });
    }
    return index;
  }
  return inRange(integer(intent, 'intent'), 0, 3, 'intent');
}

function requireXyzPcs(profile) {
  if (profile.header.pcs !== 'XYZ ') {
    throw new GfxUnsupportedError(
      `matrix-shaper profile uses ${profile.header.pcs} PCS; only XYZ is supported`,
      { field: 'pcs', value: profile.header.pcs },
    );
  }
}

function pcsToXyz(profile, values) {
  if (profile.header.pcs === 'XYZ ') {
    return { x: values[0], y: values[1], z: values[2] };
  }
  if (profile.header.pcs === 'Lab ') {
    return labToXyz({
      L: values[0] * 100,
      a: values[1] * 255 - 128,
      b: values[2] * 255 - 128,
    });
  }
  throw new GfxUnsupportedError(`unsupported PCS "${profile.header.pcs}"`, {
    field: 'pcs', value: profile.header.pcs,
  });
}

function xyzToPcs(profile, xyz) {
  if (profile.header.pcs === 'XYZ ') return [xyz.x, xyz.y, xyz.z];
  if (profile.header.pcs === 'Lab ') {
    const lab = xyzToLab(xyz);
    return [lab.L / 100, (lab.a + 128) / 255, (lab.b + 128) / 255].map(clamp01);
  }
  throw new GfxUnsupportedError(`unsupported PCS "${profile.header.pcs}"`, {
    field: 'pcs', value: profile.header.pcs,
  });
}

function labToXyz(lab) {
  const epsilon = 216 / 24389;
  const kappa = 24389 / 27;
  const fy = (lab.L + 16) / 116;
  const fx = fy + lab.a / 500;
  const fz = fy - lab.b / 200;
  const inverse = (value) => (value ** 3 > epsilon ? value ** 3 : (116 * value - 16) / kappa);
  return {
    x: PCS_ILLUMINANT.x * inverse(fx),
    y: PCS_ILLUMINANT.y * inverse(fy),
    z: PCS_ILLUMINANT.z * inverse(fz),
  };
}

function xyzToLab(xyz) {
  const epsilon = 216 / 24389;
  const kappa = 24389 / 27;
  const f = (value, reference) => {
    const ratio = value / reference;
    return ratio > epsilon ? Math.cbrt(ratio) : (kappa * ratio + 16) / 116;
  };
  const fx = f(xyz.x, PCS_ILLUMINANT.x);
  const fy = f(xyz.y, PCS_ILLUMINANT.y);
  const fz = f(xyz.z, PCS_ILLUMINANT.z);
  return { L: 116 * fy - 16, a: 500 * (fx - fy), b: 200 * (fy - fz) };
}

function parametric(curve, x) {
  const [g, a, b, c, d, e, f] = curve.params;
  switch (curve.functionType) {
    case 0:
      return x ** g;
    case 1:
      return x >= -b / a ? Math.max(0, a * x + b) ** g : 0;
    case 2:
      return x >= -b / a ? Math.max(0, a * x + b) ** g + c : c;
    case 3:
      return x >= d ? Math.max(0, a * x + b) ** g : c * x;
    case 4:
      return x >= d ? Math.max(0, a * x + b) ** g + e : c * x + f;
    default:
      throw new GfxUnsupportedError(`unknown parametric curve type ${curve.functionType}`, {
        field: 'functionType', value: curve.functionType,
      });
  }
}

function applyCurves(curves, values) {
  if (!curves) return values;
  if (curves.length !== values.length) {
    throw new GfxFormatError('curve count does not match channel count', {
      field: 'curves', value: { curves: curves.length, values: values.length },
    });
  }
  return values.map((value, index) => iccCurveEvaluate(curves[index], value));
}

function applyOptionalClut(lut, values) {
  if (!lut.clut) return values;
  return sampleClut(
    lut.clut.data,
    lut.clut.gridPoints,
    lut.inputChannels,
    lut.outputChannels,
    values,
  );
}

function applyOptionalMatrix(lut, values) {
  if (!lut.matrix) return values;
  if (values.length !== 3) {
    throw new GfxUnsupportedError('matrix stage requires three channels', {
      field: 'matrix', value: values.length,
    });
  }
  return applyMatrix(lut.matrix, values, [
    lut.matrix[9] ?? 0,
    lut.matrix[10] ?? 0,
    lut.matrix[11] ?? 0,
  ]);
}

function sampleClut(data, grids, inputChannels, outputChannels, input) {
  const coords = input.map((value, index) => clamp01(value) * (grids[index] - 1));
  const result = new Array(outputChannels).fill(0);
  const recurse = (dimension, offset, weight) => {
    if (dimension === inputChannels) {
      for (let channel = 0; channel < outputChannels; channel += 1) {
        result[channel] += data[offset + channel] * weight;
      }
      return;
    }
    const position = coords[dimension];
    const low = Math.min(grids[dimension] - 1, Math.floor(position));
    const high = Math.min(grids[dimension] - 1, low + 1);
    const fraction = position - low;
    const stride = grids.slice(dimension + 1).reduce((product, value) => product * value, 1) *
      outputChannels;
    recurse(dimension + 1, offset + low * stride, weight * (1 - fraction));
    recurse(dimension + 1, offset + high * stride, weight * fraction);
  };
  recurse(0, 0, 1);
  return result;
}

function tableLookup(table, value) {
  const position = clamp01(value) * (table.length - 1);
  const low = Math.floor(position);
  const high = Math.min(table.length - 1, low + 1);
  const fraction = position - low;
  return table[low] * (1 - fraction) + table[high] * fraction;
}

function applyMatrix(matrix, values, offsets) {
  const [r, g, b] = values;
  return [
    matrix[0] * r + matrix[1] * g + matrix[2] * b + offsets[0],
    matrix[3] * r + matrix[4] * g + matrix[5] * b + offsets[1],
    matrix[6] * r + matrix[7] * g + matrix[8] * b + offsets[2],
  ];
}

function invert3(matrix) {
  const [a, b, c, d, e, f, g, h, i] = matrix;
  const determinant = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  if (Math.abs(determinant) < 1e-12) {
    throw new GfxRangeError('ICC matrix is singular', { field: 'determinant', value: determinant });
  }
  const scale = 1 / determinant;
  return [
    (e * i - f * h) * scale, (c * h - b * i) * scale, (b * f - c * e) * scale,
    (f * g - d * i) * scale, (a * i - c * g) * scale, (c * d - a * f) * scale,
    (d * h - e * g) * scale, (b * g - a * h) * scale, (a * e - b * d) * scale,
  ];
}

// ---------------------------------------------------------------------------
// Binary helpers

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (Array.isArray(input)) return Uint8Array.from(input);
  if (input && input.buffer instanceof ArrayBuffer) {
    return new Uint8Array(input.buffer, input.byteOffset ?? 0, input.byteLength ?? input.length);
  }
  throw new GfxFormatError('ICC input must be bytes', { field: 'input', value: typeof input });
}

function readU8(bytes, offset) {
  if (offset < 0 || offset >= bytes.length) {
    throw new GfxFormatError('read past the ICC buffer', { field: 'offset', value: offset });
  }
  return bytes[offset];
}

function readU16(bytes, offset) {
  return (readU8(bytes, offset) << 8) | readU8(bytes, offset + 1);
}

function readU32(bytes, offset) {
  return (readU8(bytes, offset) * 0x1000000) +
    (readU8(bytes, offset + 1) << 16) +
    (readU8(bytes, offset + 2) << 8) +
    readU8(bytes, offset + 3);
}

function readS15(bytes, offset) {
  const value = readU32(bytes, offset);
  return value >= 0x80000000 ? (value - 0x100000000) / 65536 : value / 65536;
}

function readSignature(bytes, offset) {
  return latin1(bytes, offset, offset + 4);
}

function readS15Matrix(bytes, offset, count) {
  const values = [];
  for (let index = 0; index < count; index += 1) values.push(readS15(bytes, offset + index * 4));
  return values;
}

function readU16Table(bytes, offset, count) {
  const table = new Array(count);
  for (let index = 0; index < count; index += 1) {
    table[index] = readU16(bytes, offset + index * 2) / 65535;
  }
  return table;
}

function latin1(bytes, start, end) {
  let text = '';
  for (let index = start; index < end; index += 1) text += String.fromCharCode(bytes[index]);
  return text;
}

function utf16be(bytes, start, units) {
  let text = '';
  for (let index = 0; index < units; index += 1) {
    text += String.fromCharCode(readU16(bytes, start + index * 2));
  }
  return text;
}

function hex(bytes) {
  let text = '';
  for (const byte of bytes) text += byte.toString(16).padStart(2, '0');
  return text;
}

function bcd(byte) {
  return ((byte >> 4) & 0xf) * 10 + (byte & 0xf);
}

// ---------------------------------------------------------------------------
// Value helpers

function inputValues(input, count) {
  if (!Array.isArray(input) && !ArrayBuffer.isView(input)) {
    throw new GfxFormatError('LUT input must be an array', { field: 'input', value: input });
  }
  if (input.length !== count) {
    throw new GfxFormatError(`LUT input must have ${count} channels`, {
      field: 'input', value: input.length,
    });
  }
  return Array.from(input, (value, index) => inRange(value, 0, 1, `input[${index}]`));
}

function xyzValue(value) {
  if (!value || typeof value !== 'object') {
    throw new GfxFormatError('xyz must be an {x, y, z} triple', { field: 'xyz', value });
  }
  return {
    x: finite(value.x, 'xyz.x'),
    y: finite(value.y, 'xyz.y'),
    z: finite(value.z, 'xyz.z'),
  };
}

function textOf(tag) {
  if (!tag) return null;
  if (tag.value.kind === 'text') return tag.value.text;
  if (tag.value.kind === 'mluc' && tag.value.records.length > 0) {
    return tag.value.records[0].text;
  }
  return null;
}

function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}
