/**
 * Android resource table (`resources.arsc`) encoder and decoder.
 *
 * An APK's resources are not a directory tree at runtime: `Resources.arsc` is a
 * `ResTable` chunk containing a global value-string pool, one package, the
 * package's type/key string pools, and one `ResTable_typeSpec` plus one
 * `ResTable_type` per configuration for every resource type.
 *
 * The writer here supports the resource kinds the source compiler emits:
 * strings, integers, booleans, colors, floats, dimensions, fractions,
 * references, theme attributes, file resources (`layout`, `drawable`, ...) and
 * attribute bags. The configuration subset covers locale, density,
 * orientation, screen size, night mode and version qualifiers; anything else
 * is rejected with a located error rather than silently collapsed into the
 * default configuration.
 */

import { concatBytes, toBytes } from '../stdlib/bytes.js';
import { encodeStringPool, decodeStringPool } from './axml.js';
import { parseAndroidColor } from './xml.js';

export class ArscError extends Error {
  /**
   * @param {string} message
   * @param {{resource?: string, qualifiers?: string, cause?: unknown}} [info]
   */
  constructor(message, info = {}) {
    super(message);
    this.name = 'ArscError';
    this.resource = info.resource;
    this.qualifiers = info.qualifiers;
    if (info.cause !== undefined) this.cause = info.cause;
  }
}

export const RES_TABLE_TYPE = 0x0002;
export const RES_TABLE_PACKAGE_TYPE = 0x0200;
export const RES_TABLE_TYPE_TYPE = 0x0201;
export const RES_TABLE_TYPE_SPEC_TYPE = 0x0202;

export const RES_TABLE_HEADER_SIZE = 12;
export const RES_TABLE_PACKAGE_HEADER_SIZE = 288;
export const RES_TABLE_TYPE_HEADER_BASE = 20;
export const RES_TABLE_CONFIG_SIZE = 64;
export const RES_TABLE_ENTRY_SIZE = 8;
export const RES_TABLE_MAP_ENTRY_SIZE = 16;
export const RES_TABLE_MAP_SIZE = 12;
export const NO_ENTRY = 0xffffffff;

export const TYPE_NULL = 0x00;
export const TYPE_REFERENCE = 0x01;
export const TYPE_ATTRIBUTE = 0x02;
export const TYPE_STRING = 0x03;
export const TYPE_FLOAT = 0x04;
export const TYPE_DIMENSION = 0x05;
export const TYPE_FRACTION = 0x06;
export const TYPE_INT_DEC = 0x10;
export const TYPE_INT_HEX = 0x11;
export const TYPE_INT_BOOLEAN = 0x12;
export const TYPE_INT_COLOR_ARGB8 = 0x1c;

export const COMPLEX_UNIT_PX = 0;
export const COMPLEX_UNIT_DIP = 1;
export const COMPLEX_UNIT_SP = 2;
export const COMPLEX_UNIT_PT = 3;
export const COMPLEX_UNIT_IN = 4;
export const COMPLEX_UNIT_MM = 5;
export const COMPLEX_UNIT_FRACTION = 0;
export const COMPLEX_UNIT_FRACTION_PARENT = 1;

const COMPLEX_RADIX_23P0 = 0;
const COMPLEX_RADIX_16P7 = 1;
const COMPLEX_RADIX_8P15 = 2;
const COMPLEX_RADIX_0P23 = 3;

const DENSITIES = Object.freeze({
  ldpi: 120,
  mdpi: 160,
  tvdpi: 213,
  hdpi: 240,
  xhdpi: 320,
  xxhdpi: 480,
  xxxhdpi: 640,
  nodpi: 0xffff,
  anydpi: 0xfffe,
});

const SCREEN_SIZES = Object.freeze({ small: 1, normal: 2, large: 3, xlarge: 4 });
const UI_MODES = Object.freeze({
  car: 3, desk: 2, television: 4, appliance: 5, watch: 6, vrheadset: 7,
});
const TOUCHSCREENS = Object.freeze({ notouch: 1, stylus: 2, finger: 3 });

/** @param {number} value @returns {Uint8Array} */
function u16(value) {
  return Uint8Array.of(value & 0xff, (value >>> 8) & 0xff);
}

/** @param {number} value @returns {Uint8Array} */
function u32(value) {
  return Uint8Array.of(
    value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff,
  );
}

/** @param {Uint8Array} bytes @param {number} offset @returns {number} */
function readU16(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

/** @param {Uint8Array} bytes @param {number} offset @returns {number} */
function readU32(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) |
    (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

/** @param {number} size @param {number} align @returns {Uint8Array} */
function padding(size, align) {
  const remainder = size % align;
  return remainder === 0 ? new Uint8Array(0) : new Uint8Array(align - remainder);
}

/** @param {number} value @returns {number} */
function floatBits(value) {
  const buffer = Buffer.alloc(4);
  buffer.writeFloatLE(value, 0);
  return buffer.readUInt32LE(0);
}

// ------------------------------------------------------------- configuration

/**
 * Parse a resource directory qualifier suffix (`en-rUS-hdpi-v21`) into a
 * configuration object. Unknown qualifiers are rejected: silently ignoring
 * one would place a qualified resource in the default bucket and change
 * runtime behavior.
 *
 * @param {string} [qualifiers]
 * @returns {object}
 */
export function parseResourceConfig(qualifiers = '') {
  /** @type {Record<string, any>} */
  const config = {};
  const text = String(qualifiers).trim();
  if (!text) return config;
  const parts = text.split('-');
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    if (/^[a-z]{2,3}$/.test(part) && !Object.prototype.hasOwnProperty.call(DENSITIES, part)) {
      if (config.language) throw new ArscError(`duplicate language qualifier in "${text}"`,
        { qualifiers: text });
      config.language = part;
      continue;
    }
    if (/^r[A-Z]{2}$/.test(part)) {
      config.region = part.slice(1);
      continue;
    }
    if (/^b\+/.test(part)) {
      const tags = text.split('+');
      config.language = tags[1];
      for (let k = 2; k < tags.length; k++) {
        const tag = tags[k];
        if (/^[a-z]{2,3}$/.test(tag)) config.language = tag;
        else if (/^[A-Z]{2}$/.test(tag) || /^[0-9]{3}$/.test(tag)) config.region = tag;
        else if (/^[A-Za-z]{4}$/.test(tag)) config.script = tag;
        else config.variant = tag;
      }
      break;
    }
    if (Object.prototype.hasOwnProperty.call(DENSITIES, part)) {
      config.density = DENSITIES[part];
      continue;
    }
    if (part === 'port' || part === 'land' || part === 'square') {
      config.orientation = part === 'port' ? 1 : part === 'land' ? 2 : 3;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(SCREEN_SIZES, part)) {
      config.screenSize = SCREEN_SIZES[part];
      continue;
    }
    if (part === 'night' || part === 'notnight') {
      config.night = part === 'night';
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(UI_MODES, part)) {
      config.uiMode = UI_MODES[part];
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(TOUCHSCREENS, part)) {
      config.touchscreen = TOUCHSCREENS[part];
      continue;
    }
    if (part === 'ltr' || part === 'rtl') {
      config.layoutDirection = part;
      continue;
    }
    if (part === 'round' || part === 'notround') {
      config.round = part === 'round';
      continue;
    }
    let match = /^sw(\d+)dp$/.exec(part);
    if (match) {
      config.smallestWidthDp = Number(match[1]);
      continue;
    }
    match = /^w(\d+)dp$/.exec(part);
    if (match) {
      config.widthDp = Number(match[1]);
      continue;
    }
    match = /^h(\d+)dp$/.exec(part);
    if (match) {
      config.heightDp = Number(match[1]);
      continue;
    }
    match = /^v(\d+)$/.exec(part);
    if (match) {
      config.sdkVersion = Number(match[1]);
      continue;
    }
    throw new ArscError(`unsupported resource qualifier "${part}" in "${text}"`,
      { qualifiers: text });
  }
  return config;
}

/**
 * Canonical key for grouping resources that share a configuration.
 * @param {object} config
 * @returns {string}
 */
export function configKey(config = {}) {
  const keys = Object.keys(config).filter((key) => config[key] !== undefined).sort();
  return keys.map((key) => `${key}=${config[key]}`).join(',');
}

/**
 * Human-readable qualifier string for a configuration object.
 * @param {object} config
 * @returns {string}
 */
export function configQualifiers(config = {}) {
  const parts = [];
  if (config.language) parts.push(config.language);
  if (config.region) parts.push(`r${config.region}`);
  if (config.script) parts.push(config.script);
  if (config.screenSize) {
    parts.push(Object.keys(SCREEN_SIZES).find((key) => SCREEN_SIZES[key] === config.screenSize));
  }
  if (config.orientation) parts.push(config.orientation === 1 ? 'port'
    : config.orientation === 2 ? 'land' : 'square');
  if (config.density !== undefined) {
    parts.push(Object.keys(DENSITIES).find((key) => DENSITIES[key] === config.density) ??
      String(config.density));
  }
  if (config.touchscreen) {
    parts.push(Object.keys(TOUCHSCREENS).find((key) => TOUCHSCREENS[key] === config.touchscreen));
  }
  if (config.night !== undefined) parts.push(config.night ? 'night' : 'notnight');
  if (config.uiMode) {
    parts.push(Object.keys(UI_MODES).find((key) => UI_MODES[key] === config.uiMode));
  }
  if (config.layoutDirection) parts.push(config.layoutDirection);
  if (config.round !== undefined) parts.push(config.round ? 'round' : 'notround');
  if (config.smallestWidthDp) parts.push(`sw${config.smallestWidthDp}dp`);
  if (config.widthDp) parts.push(`w${config.widthDp}dp`);
  if (config.heightDp) parts.push(`h${config.heightDp}dp`);
  if (config.sdkVersion) parts.push(`v${config.sdkVersion}`);
  return parts.join('-');
}

/**
 * Encode a `ResTable_config` (64 bytes, all-zero fields mean "any").
 * @param {object} [config]
 * @returns {Uint8Array}
 */
export function encodeConfig(config = {}) {
  const out = new Uint8Array(RES_TABLE_CONFIG_SIZE);
  const view = new DataView(out.buffer);
  view.setUint32(0, RES_TABLE_CONFIG_SIZE, true);
  if (config.language) {
    if (config.language.length !== 2) {
      throw new ArscError(`only two-letter language qualifiers are supported, got "${config.language}"`,
        { qualifiers: configQualifiers(config) });
    }
    out[8] = config.language.charCodeAt(0);
    out[9] = config.language.charCodeAt(1);
  }
  if (config.region) {
    if (config.region.length !== 2) {
      throw new ArscError(`only two-letter region qualifiers are supported, got "${config.region}"`,
        { qualifiers: configQualifiers(config) });
    }
    out[10] = config.region.charCodeAt(0);
    out[11] = config.region.charCodeAt(1);
  }
  out[12] = config.orientation || 0;
  out[13] = config.touchscreen || 0;
  view.setUint16(14, config.density || 0, true);
  view.setUint16(24, config.sdkVersion || 0, true);
  out[28] = config.screenSize || 0;
  out[29] = config.uiMode ? (config.uiMode & 0x0f) | (config.night === undefined ? 0
    : config.night ? 0x20 : 0x10) : (config.night === undefined ? 0 : config.night ? 0x20 : 0x10);
  view.setUint16(30, config.smallestWidthDp || 0, true);
  view.setUint16(32, config.widthDp || 0, true);
  view.setUint16(34, config.heightDp || 0, true);
  if (config.script) {
    const bytes = new TextEncoder().encode(config.script);
    out.set(bytes.subarray(0, 4), 36);
  }
  if (config.variant) {
    const bytes = new TextEncoder().encode(config.variant);
    out.set(bytes.subarray(0, 8), 40);
  }
  if (config.round !== undefined) out[48] = config.round ? 1 : 2;
  if (config.layoutDirection) out[28] |= config.layoutDirection === 'rtl' ? 0x80 : 0x40;
  return out;
}

/**
 * Decode a `ResTable_config` into the plain-object form.
 * @param {Uint8Array} bytes
 * @param {number} offset
 * @returns {object}
 */
export function decodeConfig(bytes, offset) {
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, RES_TABLE_CONFIG_SIZE);
  const config = {};
  const language = String.fromCharCode(bytes[offset + 8], bytes[offset + 9]).replace(/\0/g, '');
  const region = String.fromCharCode(bytes[offset + 10], bytes[offset + 11]).replace(/\0/g, '');
  if (language) config.language = language;
  if (region) config.region = region;
  const orientation = bytes[offset + 12];
  if (orientation) config.orientation = orientation;
  const touchscreen = bytes[offset + 13];
  if (touchscreen) config.touchscreen = touchscreen;
  const density = view.getUint16(14, true);
  if (density) config.density = density;
  const sdkVersion = view.getUint16(24, true);
  if (sdkVersion) config.sdkVersion = sdkVersion;
  const screenSize = bytes[offset + 28] & 0x0f;
  if (screenSize) config.screenSize = screenSize;
  const layoutDirection = bytes[offset + 28] & 0xc0;
  if (layoutDirection === 0x40) config.layoutDirection = 'ltr';
  else if (layoutDirection === 0x80) config.layoutDirection = 'rtl';
  const uiMode = bytes[offset + 29] & 0x0f;
  if (uiMode) config.uiMode = uiMode;
  const night = bytes[offset + 29] & 0x30;
  if (night === 0x20) config.night = true;
  else if (night === 0x10) config.night = false;
  const smallestWidthDp = view.getUint16(30, true);
  if (smallestWidthDp) config.smallestWidthDp = smallestWidthDp;
  const widthDp = view.getUint16(32, true);
  if (widthDp) config.widthDp = widthDp;
  const heightDp = view.getUint16(34, true);
  if (heightDp) config.heightDp = heightDp;
  const script = new TextDecoder().decode(bytes.subarray(offset + 36, offset + 40)).replace(/\0/g, '');
  if (script) config.script = script;
  const variant = new TextDecoder().decode(bytes.subarray(offset + 40, offset + 48)).replace(/\0/g, '');
  if (variant) config.variant = variant;
  const round = bytes[offset + 48] & 0x03;
  if (round === 1) config.round = true;
  else if (round === 2) config.round = false;
  return config;
}

// ------------------------------------------------------------- value helpers

/**
 * Encode a dimension/fraction value using the `Res_value` complex format.
 * @param {number} value
 * @param {string} unit
 * @param {boolean} fraction
 * @returns {number}
 */
export function encodeComplex(value, unit, fraction = false) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) throw new ArscError(`invalid ${fraction ? 'fraction' : 'dimension'} value`);
  let units;
  if (fraction) {
    units = unit === '%p' ? COMPLEX_UNIT_FRACTION_PARENT : COMPLEX_UNIT_FRACTION;
  } else {
    switch (String(unit || 'px').toLowerCase()) {
      case 'px': units = COMPLEX_UNIT_PX; break;
      case 'dp': case 'dip': units = COMPLEX_UNIT_DIP; break;
      case 'sp': units = COMPLEX_UNIT_SP; break;
      case 'pt': units = COMPLEX_UNIT_PT; break;
      case 'in': units = COMPLEX_UNIT_IN; break;
      case 'mm': units = COMPLEX_UNIT_MM; break;
      default: throw new ArscError(`unsupported dimension unit "${unit}"`);
    }
  }
  const scaled = fraction ? numeric * (unit === '%p' ? 1 : 1) : numeric;
  // Prefer the integer radix when the value fits 24 signed bits, otherwise
  // fall back to progressively finer fixed-point radices.
  for (const [radix, shift] of [
    [COMPLEX_RADIX_23P0, 0],
    [COMPLEX_RADIX_16P7, 7],
    [COMPLEX_RADIX_8P15, 15],
    [COMPLEX_RADIX_0P23, 23],
  ]) {
    const mantissa = Math.round(scaled * (1 << shift));
    if (mantissa >= -0x800000 && mantissa <= 0x7fffff) {
      return ((mantissa & 0xffffff) << 8) | (radix << 4) | units;
    }
  }
  throw new ArscError(`value ${value} is too large to encode as a ${fraction ? 'fraction' : 'dimension'}`);
}

/**
 * @typedef {Object} ResourceValue
 * @property {'string'|'int'|'bool'|'color'|'float'|'dimension'|'fraction'|
 *   'reference'|'attribute'|'null'|'bag'} type
 * @property {any} [value]
 * @property {number|string} [id] reference target id or `type/name`
 * @property {string} [unit]
 * @property {{parent?: number|string, entries: {name: number|string,
 *   value: ResourceValue}[]}} [bag]
 */

/**
 * Encode a resource value descriptor. String values are resolved against the
 * global string pool through `intern`.
 *
 * @param {ResourceValue} value
 * @param {(text: string) => number} intern
 * @param {Map<string, number>} symbols
 * @param {string} resourceName
 * @returns {{dataType: number, data: number}}
 */
function encodeValue(value, intern, symbols, resourceName) {
  const fail = (message) => {
    throw new ArscError(`${message} in resource "${resourceName}"`, { resource: resourceName });
  };
  if (!value || typeof value !== 'object') fail('missing resource value');
  switch (value.type) {
    case 'string':
      return { dataType: TYPE_STRING, data: intern(String(value.value ?? '')) };
    case 'int':
      return { dataType: TYPE_INT_DEC, data: Number(value.value) | 0 };
    case 'hex':
      return { dataType: TYPE_INT_HEX, data: Number(value.value) >>> 0 };
    case 'bool':
      return { dataType: TYPE_INT_BOOLEAN, data: value.value ? 0xffffffff : 0 };
    case 'color': {
      let argb = value.value;
      if (typeof argb === 'string') argb = parseColor(argb);
      return { dataType: TYPE_INT_COLOR_ARGB8, data: Number(argb) >>> 0 };
    }
    case 'float':
      return { dataType: TYPE_FLOAT, data: floatBits(Number(value.value)) };
    case 'dimension':
      return { dataType: TYPE_DIMENSION, data: encodeComplex(Number(value.value), value.unit, false) };
    case 'fraction':
      return { dataType: TYPE_FRACTION, data: encodeComplex(Number(value.value), value.unit || '%', true) };
    case 'reference': {
      const id = resolveId(value.id, symbols);
      if (id === undefined) fail(`unresolved resource reference "${value.id}"`);
      return { dataType: TYPE_REFERENCE, data: id };
    }
    case 'attribute': {
      const id = resolveId(value.id, symbols);
      if (id === undefined) fail(`unresolved theme attribute "${value.id}"`);
      return { dataType: TYPE_ATTRIBUTE, data: id };
    }
    case 'null':
      return { dataType: TYPE_NULL, data: value.value === 'empty' ? 1 : 0 };
    default:
      fail(`unsupported resource value type "${value.type}"`);
  }
}

/** @param {string} text @returns {number} */
export function parseColor(text) {
  return parseAndroidColor(String(text).replace(/^#/, ''), ArscError);
}

/** @param {number|string|undefined} id @param {Map<string, number>} symbols @returns {number|undefined} */
function resolveId(id, symbols) {
  if (typeof id === 'number') return id >>> 0;
  if (typeof id !== 'string') return undefined;
  if (/^0x[0-9a-fA-F]+$/.test(id)) return Number.parseInt(id, 16) >>> 0;
  if (/^\d+$/.test(id)) return Number(id) >>> 0;
  return symbols.get(id);
}

// -------------------------------------------------------------- id assignment

/**
 * @typedef {Object} ResourceRecord
 * @property {string} type
 * @property {string} name
 * @property {object} [config]
 * @property {ResourceValue} value
 * @property {number} [id]
 * @property {number} [typeId]
 * @property {number} [entryIndex]
 */

/**
 * Assign stable resource IDs. Type IDs are allocated in sorted type-name order
 * and entry IDs in sorted resource-name order, so the same input always yields
 * the same `0x7f...` identifiers.
 *
 * @param {ResourceRecord[]} resources
 * @param {{packageId?: number}} [options]
 * @returns {{resources: ResourceRecord[], symbols: Map<string, number>,
 *   typeIds: Map<string, number>, packageId: number}}
 */
export function assignResourceIds(resources, options = {}) {
  const packageId = options.packageId ?? 0x7f;
  if (!Number.isInteger(packageId) || packageId < 1 || packageId > 0xff) {
    throw new ArscError(`invalid package id ${packageId}`);
  }
  /** @type {Map<string, Set<string>>} */
  const namesByType = new Map();
  for (const resource of resources) {
    if (!resource || typeof resource.type !== 'string' || typeof resource.name !== 'string') {
      throw new ArscError('resource is missing a type or name');
    }
    if (!namesByType.has(resource.type)) namesByType.set(resource.type, new Set());
    namesByType.get(resource.type).add(resource.name);
  }
  const typeNames = [...namesByType.keys()].sort();
  if (typeNames.length > 0xff) throw new ArscError('too many resource types');
  const typeIds = new Map();
  const entryIndexes = new Map();
  typeNames.forEach((type, index) => {
    typeIds.set(type, index + 1);
    const names = [...namesByType.get(type)].sort();
    names.forEach((name, entry) => entryIndexes.set(`${type}/${name}`, entry));
  });
  const symbols = new Map();
  for (const [key, entry] of entryIndexes) {
    const type = key.slice(0, key.indexOf('/'));
    const typeId = typeIds.get(type);
    symbols.set(key, ((packageId << 24) | (typeId << 16) | entry) >>> 0);
  }
  const assigned = resources.map((resource) => {
    const key = `${resource.type}/${resource.name}`;
    return {
      ...resource,
      id: symbols.get(key),
      typeId: typeIds.get(resource.type),
      entryIndex: entryIndexes.get(key),
    };
  });
  return { resources: assigned, symbols, typeIds, packageId };
}

// ------------------------------------------------------------------ encoding

/**
 * @typedef {Object} ResourceTableInput
 * @property {string} packageName
 * @property {number} [packageId]
 * @property {ResourceRecord[]} resources
 * @property {Map<string, number>} [symbols]
 */

/**
 * Encode `resources.arsc`.
 * @param {ResourceTableInput} input
 * @returns {Uint8Array}
 */
export function encodeResourceTable(input) {
  const packageName = String(input.packageName || '');
  if (!packageName) throw new ArscError('resource table needs a package name');
  const packageId = input.packageId ?? 0x7f;
  const assigned = assignResourceIds(input.resources, { packageId });
  const symbols = input.symbols || assigned.symbols;
  /** @type {ResourceRecord[]} */
  const resources = assigned.resources.map((resource) => ({
    ...resource,
    id: symbols.get(`${resource.type}/${resource.name}`) ?? resource.id,
  }));
  const typeIds = assigned.typeIds;

  // Group by type, then configuration. Sorting makes the byte layout stable.
  /** @type {Map<string, ResourceRecord[]>} */
  const byType = new Map();
  for (const resource of resources) {
    if (!byType.has(resource.type)) byType.set(resource.type, []);
    byType.get(resource.type).push(resource);
  }
  const typeNames = [...byType.keys()].sort();

  /** @type {string[]} */
  const keyStrings = [];
  const keyIndex = new Map();
  /** @param {string} name */
  function internKey(name) {
    let index = keyIndex.get(name);
    if (index === undefined) {
      index = keyStrings.length;
      keyStrings.push(name);
      keyIndex.set(name, index);
    }
    return index;
  }

  /** @type {string[]} */
  const globalStrings = [];
  const globalIndex = new Map();
  /** @param {string} text */
  function internString(text) {
    let index = globalIndex.get(text);
    if (index === undefined) {
      index = globalStrings.length;
      globalStrings.push(text);
      globalIndex.set(text, index);
    }
    return index;
  }

  /** @param {ResourceRecord} resource */
  function collectStrings(resource) {
    const value = resource.value;
    if (!value) return;
    if (value.type === 'string') internString(String(value.value ?? ''));
    else if (value.type === 'bag' && value.bag) {
      for (const entry of value.bag.entries || []) collectValueStrings(entry.value);
    }
  }
  /** @param {ResourceValue} value */
  function collectValueStrings(value) {
    if (!value) return;
    if (value.type === 'string') internString(String(value.value ?? ''));
    else if (value.type === 'bag' && value.bag) {
      for (const entry of value.bag.entries || []) collectValueStrings(entry.value);
    }
  }

  // Sort resources by type/name/config for deterministic pools and chunks.
  const sorted = resources.slice().sort((a, b) => {
    if (a.type !== b.type) return a.type < b.type ? -1 : 1;
    if (a.name !== b.name) return a.name < b.name ? -1 : 1;
    return configKey(a.config) < configKey(b.config) ? -1 : 1;
  });
  for (const resource of sorted) collectStrings(resource);

  /** @type {Map<string, Map<string, ResourceRecord>>} */
  const groups = new Map();
  /** @type {Map<string, number>} */
  const entryCounts = new Map();
  for (const resource of sorted) {
    internKey(resource.name);
    if (!groups.has(resource.type)) groups.set(resource.type, new Map());
    const key = configKey(resource.config);
    if (!groups.get(resource.type).has(key)) groups.get(resource.type).set(key, new Map());
    groups.get(resource.type).get(key).set(resource.name, resource);
    entryCounts.set(resource.type, Math.max(entryCounts.get(resource.type) ?? 0,
      resource.entryIndex + 1));
  }

  /** @type {Uint8Array[]} */
  const typeChunks = [];
  for (const type of typeNames) {
    const typeId = typeIds.get(type);
    const count = entryCounts.get(type) ?? 0;
    const specFlags = new Uint8Array(count * 4);
    const specBody = concatBytes(u32(count), specFlags);
    typeChunks.push(concatBytes(
      u16(RES_TABLE_TYPE_SPEC_TYPE), u16(16), u32(16 + specFlags.length),
      Uint8Array.of(typeId, 0), u16(0), specBody,
    ));

    const configs = [...groups.get(type).keys()].sort((a, b) => (a === '' ? -1 : b === '' ? 1
      : a < b ? -1 : 1));
    for (const key of configs) {
      const entries = groups.get(type).get(key);
      const config = entries.values().next().value.config || {};
      const configBytes = encodeConfig(config);
      const headerSize = RES_TABLE_TYPE_HEADER_BASE + configBytes.length;
      const entriesStart = headerSize + count * 4;
      const offsets = new Uint8Array(count * 4).fill(0xff);
      const offsetView = new DataView(offsets.buffer);
      /** @type {Uint8Array[]} */
      const payload = [];
      let dataOffset = entriesStart;
      for (let index = 0; index < count; index++) {
        const resource = [...entries.values()].find((candidate) => candidate.entryIndex === index);
        if (!resource) continue;
        const bytes = encodeResourceEntry(resource, internKey, internString, symbols);
        offsetView.setUint32(index * 4, dataOffset - entriesStart, true);
        payload.push(bytes);
        dataOffset += bytes.length;
      }
      const body = concatBytes(
        Uint8Array.of(typeId, 0), u16(0), u32(count), u32(entriesStart),
        configBytes, offsets, ...payload,
      );
      typeChunks.push(concatBytes(...[
        u16(RES_TABLE_TYPE_TYPE), u16(headerSize), u32(8 + body.length), body,
      ]));
    }
  }

  const typeStringsPool = encodeStringPool(typeNames);
  const keyStringsPool = encodeStringPool(keyStrings);
  const typeStringsOffset = RES_TABLE_PACKAGE_HEADER_SIZE;
  const keyStringsOffset = typeStringsOffset + typeStringsPool.length;

  const packageNameBytes = Buffer.from(packageName, 'utf16le');
  if (packageNameBytes.length > 256) throw new ArscError('package name is too long');
  const nameField = new Uint8Array(256);
  nameField.set(packageNameBytes.subarray(0, 256));

  const packageHeader = concatBytes(...[
    u16(RES_TABLE_PACKAGE_TYPE), u16(RES_TABLE_PACKAGE_HEADER_SIZE),
    u32(0), // patched below
    u32(packageId), nameField,
    u32(typeStringsOffset), u32(typeNames.length),
    u32(keyStringsOffset), u32(keyStrings.length),
    u32(0),
  ]);
  const packageBody = concatBytes(...[
    packageHeader, typeStringsPool, keyStringsPool, ...typeChunks,
  ]);
  new DataView(packageBody.buffer).setUint32(4, packageBody.length, true);

  const globalPool = encodeStringPool(globalStrings);
  const tableBody = concatBytes(...[globalPool, packageBody]);
  const header = concatBytes(...[
    u16(RES_TABLE_TYPE), u16(RES_TABLE_HEADER_SIZE), u32(8 + tableBody.length), u32(1),
  ]);
  return concatBytes(...[header, tableBody]);
}

/**
 * @param {ResourceRecord} resource
 * @param {(name: string) => number} internKey
 * @param {(text: string) => number} internString
 * @param {Map<string, number>} symbols
 * @returns {Uint8Array}
 */
function encodeResourceEntry(resource, internKey, internString, symbols) {
  const key = internKey(resource.name);
  const value = resource.value;
  if (value && value.type === 'bag') {
    const bag = value.bag || { entries: [] };
    const entries = bag.entries || [];
    /** @type {Uint8Array[]} */
    const maps = [];
    for (const entry of entries) {
      const name = resolveId(entry.name, symbols);
      if (name === undefined) {
        throw new ArscError(
          `unresolved bag entry "${entry.name}" in resource "${resource.type}/${resource.name}"`,
          { resource: `${resource.type}/${resource.name}` });
      }
      const encoded = encodeValue(entry.value, internString, symbols,
        `${resource.type}/${resource.name}`);
      maps.push(concatBytes(...[
        u32(name), u16(8), Uint8Array.of(0, encoded.dataType), u32(encoded.data),
      ]));
    }
    const parent = bag.parent === undefined ? 0 : (resolveId(bag.parent, symbols) ?? 0);
    return concatBytes(...[
      u16(RES_TABLE_MAP_ENTRY_SIZE), u16(0x0001), u32(key), u32(parent), u32(entries.length),
      ...maps,
    ]);
  }
  const encoded = encodeValue(value, internString, symbols, `${resource.type}/${resource.name}`);
  return concatBytes(...[
    u16(RES_TABLE_ENTRY_SIZE), u16(0), u32(key),
    u16(8), Uint8Array.of(0, encoded.dataType), u32(encoded.data),
  ]);
}

// ------------------------------------------------------------------ decoding

/**
 * Decode `resources.arsc` into a resource list. The decoder is intentionally
 * independent of the writer so tests can round-trip and `aapt dump resources`
 * can inspect APKs produced by other tools.
 *
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} input
 * @returns {{packageName: string, packageId: number, resources: object[],
 *   globalStrings: string[], typeNames: string[], keyNames: string[]}}
 */
export function decodeResourceTable(input) {
  const bytes = toBytes(input);
  if (bytes.length < RES_TABLE_HEADER_SIZE || readU16(bytes, 0) !== RES_TABLE_TYPE) {
    throw new ArscError('not a resource table');
  }
  let offset = readU16(bytes, 2);
  const tableEnd = Math.min(bytes.length, readU32(bytes, 4));
  let globalStrings = [];
  let packageName = '';
  let packageId = 0;
  /** @type {object[]} */
  const resources = [];
  let typeNames = [];
  let keyNames = [];

  while (offset + 8 <= tableEnd) {
    const type = readU16(bytes, offset);
    const headerSize = readU16(bytes, offset + 2);
    const size = readU32(bytes, offset + 4);
    if (size < 8 || offset + size > bytes.length) throw new ArscError('truncated resource table chunk');
    const end = offset + size;
    if (type === 0x0001) {
      globalStrings = decodeStringPool(bytes, offset);
    } else if (type === RES_TABLE_PACKAGE_TYPE) {
      packageId = readU32(bytes, offset + 8);
      packageName = Buffer.from(bytes.subarray(offset + 12, offset + 12 + 256))
        .toString('utf16le').replace(/\0+$/, '');
      const typeStringsOffset = readU32(bytes, offset + 268);
      const keyStringsOffset = readU32(bytes, offset + 276);
      typeNames = decodeStringPool(bytes, offset + typeStringsOffset);
      keyNames = decodeStringPool(bytes, offset + keyStringsOffset);
      let child = offset + headerSize;
      /** @type {Map<number, string>} */
      const typeNamesById = new Map();
      typeNames.forEach((name, index) => typeNamesById.set(index + 1, name));
      while (child + 8 <= end) {
        const childType = readU16(bytes, child);
        const childHeader = readU16(bytes, child + 2);
        const childSize = readU32(bytes, child + 4);
        if (childSize < 8 || child + childSize > end) break;
        if (childType === RES_TABLE_TYPE_TYPE) {
          const typeId = bytes[child + 8];
          const entryCount = readU32(bytes, child + 12);
          const entriesStart = readU32(bytes, child + 16);
          const config = decodeConfig(bytes, child + RES_TABLE_TYPE_HEADER_BASE);
          const offsetsStart = child + childHeader;
          const typeName = typeNamesById.get(typeId) || `type${typeId}`;
          for (let index = 0; index < entryCount; index++) {
            const entryOffset = readU32(bytes, offsetsStart + index * 4);
            if (entryOffset === NO_ENTRY) continue;
            const entryStart = child + entriesStart + entryOffset;
            if (entryStart + RES_TABLE_ENTRY_SIZE > child + childSize) continue;
            const entrySize = readU16(bytes, entryStart);
            const flags = readU16(bytes, entryStart + 2);
            const keyIndex = readU32(bytes, entryStart + 4);
            const name = keyNames[keyIndex] ?? `entry${index}`;
            if (flags & 0x0001) {
              const parent = readU32(bytes, entryStart + 8);
              const count = readU32(bytes, entryStart + 12);
              const entries = [];
              let mapOffset = entryStart + Math.max(entrySize, RES_TABLE_MAP_ENTRY_SIZE);
              for (let m = 0; m < count; m++) {
                if (mapOffset + RES_TABLE_MAP_SIZE > child + childSize) break;
                const mapName = readU32(bytes, mapOffset);
                const dataType = bytes[mapOffset + 7];
                const data = readU32(bytes, mapOffset + 8);
                entries.push({ name: mapName, value: decodeValue(dataType, data, globalStrings) });
                mapOffset += RES_TABLE_MAP_SIZE;
              }
              resources.push({
                type: typeName, name, config,
                id: ((packageId << 24) | (typeId << 16) | index) >>> 0,
                value: { type: 'bag', bag: { parent: parent || undefined, entries } },
              });
            } else {
              const valueOffset = entryStart + entrySize;
              const dataType = bytes[valueOffset + 3];
              const data = readU32(bytes, valueOffset + 4);
              resources.push({
                type: typeName, name, config,
                id: ((packageId << 24) | (typeId << 16) | index) >>> 0,
                value: decodeValue(dataType, data, globalStrings),
              });
            }
          }
        }
        child += childSize;
      }
    }
    offset = end;
  }
  return { packageName, packageId, resources, globalStrings, typeNames, keyNames };
}

/** @param {number} dataType @param {number} data @param {string[]} strings @returns {object} */
function decodeValue(dataType, data, strings) {
  switch (dataType) {
    case TYPE_STRING: return { type: 'string', value: strings[data] ?? '' };
    case TYPE_REFERENCE: return { type: 'reference', id: data >>> 0 };
    case TYPE_ATTRIBUTE: return { type: 'attribute', id: data >>> 0 };
    case TYPE_INT_DEC: return { type: 'int', value: data | 0 };
    case TYPE_INT_HEX: return { type: 'hex', value: data >>> 0 };
    case TYPE_INT_BOOLEAN: return { type: 'bool', value: data !== 0 };
    case TYPE_INT_COLOR_ARGB8: return { type: 'color', value: data >>> 0 };
    case TYPE_FLOAT: {
      const buffer = Buffer.alloc(4);
      buffer.writeUInt32LE(data >>> 0, 0);
      return { type: 'float', value: buffer.readFloatLE(0) };
    }
    case TYPE_DIMENSION: return decodeComplex(data, false);
    case TYPE_FRACTION: return decodeComplex(data, true);
    case TYPE_NULL: return { type: 'null', value: data === 1 ? 'empty' : undefined };
    default: return { type: 'unknown', dataType, data };
  }
}

/** @param {number} data @param {boolean} fraction @returns {object} */
function decodeComplex(data, fraction) {
  const mantissa = (data >>> 8) & 0xffffff;
  const signed = mantissa & 0x800000 ? mantissa - 0x1000000 : mantissa;
  const radix = (data >>> 4) & 0x3;
  const unitCode = data & 0xf;
  const multiplier = [1, 128, 32768, 8388608][radix];
  const value = signed / multiplier;
  if (fraction) {
    return { type: 'fraction', value, unit: unitCode === 1 ? '%p' : '%' };
  }
  const units = ['px', 'dp', 'sp', 'pt', 'in', 'mm'];
  return { type: 'dimension', value, unit: units[unitCode] || 'px' };
}
