/**
 * Portable TrueType/OpenType/WOFF1 font support.
 *
 *   const font = new Font(bytes);       // WOFF1 is converted to SFNT on input
 *   font.glyphForCodePoint(0x41)        // cmap lookup
 *   font.path(glyphID)                  // SVG path data
 *   font.advanceWidth(glyphID)
 *
 * The module is pure ECMAScript over `Uint8Array`. It deliberately rejects
 * WOFF2 and CFF outlines instead of guessing: `glyf` is required for outlines.
 */

import { toBytes } from '../stdlib/bytes.js';
import {
  convertWoffToSfnt,
  detectFontFormat,
  FontError,
  parseSfnt,
  parseWoff,
} from './sfnt.js';
import {
  convertWoff2ToSfnt,
  parseWoff2,
  Woff2Directory,
  Woff2TableEntry,
} from './woff2.js';
import {
  parseCmap,
  parseHead,
  parseHhea,
  parseHmtx,
  parseLoca,
  parseMaxp,
  parseName,
  parseOS2,
  parsePost,
} from './tables.js';
import { contoursToPath, GlyphParser } from './glyf.js';

export { FontError } from './sfnt.js';
export {
  SfntDirectory,
  WoffDirectory,
  TableEntry,
  parseSfnt,
  parseWoff,
  convertWoffToSfnt,
  buildSfnt,
  verifySfntChecksum,
  detectFontFormat,
  checksum,
  readU16,
  readS16,
  readU32,
  readS32,
  readTag,
  writeU16,
  writeU32,
} from './sfnt.js';
export {
  parseHead,
  parseMaxp,
  parseHhea,
  parseHmtx,
  parseLoca,
  parseCmap,
  parseName,
  parseOS2,
  parsePost,
} from './tables.js';
export { GlyphParser, contoursToPath } from './glyf.js';
export {
  Woff2Directory,
  Woff2TableEntry,
  parseWoff2,
  convertWoff2ToSfnt,
} from './woff2.js';
export { IconSet, parseIconManifest } from './icons.js';

export class Font {
  /**
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
   * @param {{verify?:boolean, cache?:boolean}} [options]
   */
  constructor(input, options = {}) {
    const source = toBytes(input);
    const format = detectFontFormat(source);
    if (format === 'unknown') {
      throw new FontError('not a recognized SFNT, WOFF1 or WOFF2 font');
    }
    this.sourceFormat = format;
    this.sourceBytes = source;
    /** @type {import('./sfnt.js').WoffDirectory|null} */
    this.woff = format === 'woff' ? parseWoff(source) : null;
    /** @type {Woff2Directory|null} */
    this.woff2 = format === 'woff2' ? parseWoff2(source) : null;
    this.sfntBytes = format === 'woff'
      ? convertWoffToSfnt(source, options)
      : format === 'woff2'
        ? convertWoff2ToSfnt(this.woff2)
        : source;
    this.directory = parseSfnt(this.sfntBytes);
    this.options = { cache: options.cache !== false };
    this._head = null;
    this._maxp = null;
    this._hhea = null;
    this._hmtx = null;
    this._loca = null;
    this._cmap = null;
    this._name = null;
    this._os2 = null;
    this._post = null;
    this._glyphs = null;
  }

  /** @param {string} tag */
  table(tag) {
    return this.directory.table(tag);
  }

  /** @param {string} tag */
  requireTable(tag) {
    return this.directory.requireTable(tag);
  }

  get head() {
    return this._head ?? (this._head = parseHead(this.requireTable('head')));
  }

  get maxp() {
    return this._maxp ?? (this._maxp = parseMaxp(this.requireTable('maxp')));
  }

  get hhea() {
    return this._hhea ?? (this._hhea = parseHhea(this.requireTable('hhea')));
  }

  get hmtx() {
    if (!this._hmtx) {
      this._hmtx = parseHmtx(this.requireTable('hmtx'), this.hhea.numberOfHMetrics, this.numGlyphs);
    }
    return this._hmtx;
  }

  get loca() {
    if (!this._loca) {
      const loca = this.table('loca');
      if (!loca) throw new FontError('font has no loca table');
      this._loca = parseLoca(loca, this.numGlyphs, this.head.indexToLocFormat);
    }
    return this._loca;
  }

  get cmap() {
    return this._cmap ?? (this._cmap = parseCmap(this.requireTable('cmap')));
  }

  get name() {
    if (!this._name) {
      const table = this.table('name');
      this._name = table ? parseName(table) : null;
    }
    return this._name;
  }

  get os2() {
    if (!this._os2) {
      const table = this.table('OS/2');
      this._os2 = table ? parseOS2(table) : null;
    }
    return this._os2;
  }

  get post() {
    if (!this._post) {
      const table = this.table('post');
      this._post = table ? parsePost(table) : null;
    }
    return this._post;
  }

  get numGlyphs() {
    return this.maxp.numGlyphs;
  }

  get unitsPerEm() {
    return this.head.unitsPerEm;
  }

  get ascender() {
    return this.hhea.ascender;
  }

  get descender() {
    return this.hhea.descender;
  }

  get lineGap() {
    return this.hhea.lineGap;
  }

  get family() {
    return this.name ? this.name.get(1) : null;
  }

  get subfamily() {
    return this.name ? this.name.get(2) : null;
  }

  get fullName() {
    return this.name ? this.name.get(4) : null;
  }

  get postScriptName() {
    return this.name ? this.name.get(6) : null;
  }

  get glyphs() {
    if (!this._glyphs) {
      const glyf = this.table('glyf');
      if (!glyf) throw new FontError('font has no glyf table; CFF outlines are not supported');
      this._glyphs = new GlyphParser(glyf, this.loca, { cache: this.options.cache });
    }
    return this._glyphs;
  }

  /** @param {number} codePoint */
  glyphForCodePoint(codePoint) {
    return this.cmap.lookup(codePoint >>> 0);
  }

  /** @param {number} glyphID */
  codePointForGlyph(glyphID) {
    return this.cmap.glyphToCodePoint(glyphID);
  }

  /** @param {number} glyphID */
  advanceWidth(glyphID) {
    return this.hmtx.advanceWidth[glyphID] ?? 0;
  }

  /** @param {number} glyphID */
  leftSideBearing(glyphID) {
    return this.hmtx.leftSideBearing[glyphID] ?? 0;
  }

  /** @param {number} glyphID */
  metrics(glyphID) {
    return {
      advanceWidth: this.advanceWidth(glyphID),
      leftSideBearing: this.leftSideBearing(glyphID),
    };
  }

  /**
   * Parsed outline, including composite components.
   * @param {number} glyphID
   */
  glyph(glyphID) {
    return this.glyphs.glyph(glyphID);
  }

  /**
   * SVG path data. Coordinates are in font units by default, with y flipped
   * into SVG space.
   * @param {number} glyphID
   * @param {{flipY?:boolean, scale?:number, x?:number, y?:number, precision?:number}} [options]
   */
  path(glyphID, options = {}) {
    return this.glyphs.path(glyphID, options);
  }

  /**
   * Path for a Unicode code point. Returns `''` when the character is absent.
   * @param {number} codePoint
   * @param {object} [options]
   */
  pathForCodePoint(codePoint, options = {}) {
    const glyph = this.glyphForCodePoint(codePoint);
    if (!glyph) return '';
    return this.path(glyph, options);
  }

  /** @param {number} size */
  scaleFor(size) {
    return size / this.unitsPerEm;
  }
}

/**
 * Convenience constructor.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @param {object} [options]
 */
export function loadFont(input, options = {}) {
  return new Font(input, options);
}
