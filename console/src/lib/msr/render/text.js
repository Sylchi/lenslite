/**
 * Text measurement and glyph painting for the HTML renderer.
 *
 * Runs are measured with the same cmap/hmtx advances the SVG renderer uses.
 * Layout pre-resolves every code point to a font face, glyph id and user
 * space position; painting flattens those outlines with the shared scanline
 * filler. Unknown whitespace-only code points fall back to the previous
 * advance like the SVG text path; missing text glyphs throw a located error.
 */

import { SvgError, parseColor, flattenPath, glyphToSegments } from '../svg/index.js';

/** @typedef {{element:any, line:number, column:number}} SourceElement */

/**
 * Measurement helper bound to a font collection.
 * Caches word widths per style signature to keep wrapping cheap.
 */
export class TextMeasure {
  /** @param {import('../svg/index.js').FontCollection} fonts */
  constructor(fonts, options = {}) {
    this.fonts = fonts;
    this.relaxed = options.relaxed === true;
    /** @type {Map<string, number>} */
    this.cache = new Map();
  }

  /**
   * Advance width of a text run in px.
   * @param {string} text
   * @param {object} style {fontSize, fontWeight, fontFamily, fontStyle, letterSpacing}
   */
  width(text, style) {
    const key = `${style.fontSize}|${style.fontWeight}|${style.fontFamily}|` +
      `${style.fontStyle}|${style.letterSpacing}|${text}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;
    let total = 0;
    for (const character of text) {
      const codePoint = character.codePointAt(0);
      const measured = this.faceFor(style, codePoint);
      total += measured.face.font.advanceWidth(measured.glyphID) *
        style.fontSize / measured.face.font.unitsPerEm + style.letterSpacing;
    }
    this.cache.set(key, total);
    return total;
  }

  /**
   * Face that covers a code point, with the space fallback used by the SVG
   * text path.
   * @param {object} style @param {number} codePoint
   */
  faceFor(style, codePoint) {
    for (const face of this.fonts.ranked(style)) {
      const glyphID = face.font.glyphForCodePoint(codePoint);
      if (glyphID !== 0) return { face, glyphID };
    }
    if (isSpace(codePoint)) {
      const face = this.fonts.select(style);
      return { face, glyphID: 0 };
    }
    if (this.relaxed) {
      // Browser mode substitutes '?' for glyphs the embedded fonts lack.
      for (const face of this.fonts.ranked(style)) {
        const glyphID = face.font.glyphForCodePoint(0x3f);
        if (glyphID !== 0) return { face, glyphID };
      }
      return { face: this.fonts.select(style), glyphID: 0 };
    }
    throw new SvgError(`font has no glyph for U+${codePoint.toString(16).toUpperCase()}`);
  }

  /**
   * Typical fixed-width character used to size text-like inputs.
   * @param {object} style
   */
  charUnit(style) {
    return this.width('0', style);
  }

  /**
   * First fitting ascent/descent pair for a style, in px.
   * @param {object} style
   */
  metrics(style) {
    const face = this.fonts.select(style);
    const font = face.font;
    const scale = style.fontSize / font.unitsPerEm;
    return {
      ascent: font.ascender * scale,
      descent: -font.descender * scale,
      lineGap: font.lineGap * scale,
      line: (font.ascender - font.descender + font.lineGap) * scale,
    };
  }
}

/** @param {number} codePoint */
function isSpace(codePoint) {
  return codePoint === 0x20 || (codePoint >= 0x09 && codePoint <= 0x0d) ||
    codePoint === 0xa0;
}

/**
 * Split source text into whitespace and word tokens with collapsed runs.
 * @param {string} text
 * @param {boolean} preserve true for `white-space: pre`
 */
export function splitWhitespace(text, preserve) {
  /** @type {Array<{text:string, space:boolean}>} */
  const tokens = [];
  if (preserve) {
    // keep newlines as explicit break tokens, other runs verbatim
    let first = true;
    for (const part of text.split('\n')) {
      if (!first) tokens.push({ text: '\n', space: true, newline: true });
      first = false;
      for (const run of part.match(/\s+|[^\s]+/g) ?? []) {
        tokens.push({ text: run, space: /^\s+$/.test(run) });
      }
    }
    return tokens;
  }
  for (const token of text.match(/\s+|[^\s]+/g) ?? []) {
    if (/^\s+$/.test(token)) {
      tokens.push({ text: ' ', space: true });
    } else {
      tokens.push({ text: token, space: false });
    }
  }
  return tokens;
}

/**
 * Paint one laid-out glyph run into a surface.
 * @param {import('../svg/index.js').Surface} surface
 * @param {{glyphs:Array<object>, color:{r,g,b,a}, x:number, baseline:number,
 *          opacity?:number, tolerance?:number}} run
 */
export function paintGlyphRun(surface, run) {
  if (run.glyphs.length === 0) return;
  /** @type {Array<object>} */
  const segments = [];
  for (const glyph of run.glyphs) {
    glyphToSegments(glyph.face, glyph.glyphID,
      run.x + glyph.x, run.baseline, glyph.fontScale, segments);
  }
  const tolerance = run.tolerance ?? 0.15;
  const contours = flattenPath(segments, { tolerance });
  surface.fillContours(contours, run.color, { opacity: run.opacity ?? 1 });
}

/** Style fields the glyph painter needs, resolved from a computed style. */
export function textStyle(computed, parent) {
  const fontSize = computed.fontSize ?? parent?.fontSize ?? 16;
  return {
    fontSize,
    fontWeight: Number(computed.fontWeight) || 400,
    fontFamily: computed.fontFamily ?? 'sans-serif',
    fontStyle: computed.fontStyle ?? 'normal',
    letterSpacing: computed.letterSpacing ?? 0,
    color: computed.color ?? parseColor('#000'),
  };
}
