/**
 * SVG text layout and glyph outlines.
 *
 * Text is laid out in user space from glyph advance widths (cmap + hmtx); no
 * kerning, shaping or GPOS is applied, which matches the icon/UI use cases this
 * rasterizer targets. Fonts are selected from a `FontCollection` with the CSS
 * family/weight/style rules, and missing glyphs fail loudly rather than
 * disappearing.
 *
 * `<text>` and `<tspan>` positioning supports `x`, `y`, `dx` and `dy` (single
 * values or lists), `text-anchor` per text chunk, `letter-spacing` and the
 * `xml:space`/`default` whitespace rules. Each text chunk starts at an absolute
 * position (`x`/`y`), exactly as SVG 1.1 defines it, so `text-anchor` applies to
 * the correct run when several tspans are present.
 */

import { SvgError, atElement } from '../errors.js';
import { parseLength } from './numbers.js';
import { styleFor, initialStyle } from './style.js';
import { applyMatrix } from './transform.js';
import { Font } from '../font/index.js';

/** @typedef {{x:number, y:number}} Point */

const ITALIC_STYLES = new Set(['italic', 'oblique']);
const GENERIC_FAMILIES = new Set([
  'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui',
  'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded', 'emoji', 'math',
  'fangsong',
]);

/**
 * One registered font with the metadata used for CSS matching.
 */
export class FontFace {
  /**
   * @param {Font|Uint8Array|ArrayBuffer} input
   * @param {{family?:string|string[], weight?:number|string, style?:string,
   *          generic?:string|string[], default?:boolean}} [options]
   */
  constructor(input, options = {}) {
    /** @type {Font} */
    this.font = input instanceof Font ? input : new Font(input);
    const families = options.family ?? options.families ?? this.font.family ?? 'sans-serif';
    this.families = normalizeFamilies(families);
    this.generics = normalizeFamilies(options.generic ?? []);
    this.weight = normalizeWeight(options.weight ?? this.font.os2?.weightClass ??
      subfamilyWeight(this.font.subfamily));
    this.style = normalizeStyle(options.style ?? subfamilyStyle(this.font.subfamily));
    this.default = Boolean(options.default);
  }

  /** @param {number} codePoint */
  hasGlyph(codePoint) {
    return this.font.glyphForCodePoint(codePoint) !== 0;
  }

  get label() {
    return this.families.join(', ');
  }
}

/**
 * A set of font faces with CSS family/weight/style matching.
 */
export class FontCollection {
  constructor() {
    /** @type {FontFace[]} */
    this.faces = [];
    /** @type {FontFace|null} */
    this.defaultFace = null;
  }

  /** @param {FontFace|Font|Uint8Array|ArrayBuffer} faceOrFont @param {object} [options] */
  add(faceOrFont, options = {}) {
    const face = faceOrFont instanceof FontFace
      ? faceOrFont : new FontFace(faceOrFont, options);
    this.faces.push(face);
    if (face.default || !this.defaultFace) this.defaultFace = face;
    return face;
  }

  get size() {
    return this.faces.length;
  }

  /**
   * Faces in preference order for a computed style.
   * @param {{fontFamily?:string, fontWeight?:number, fontStyle?:string}} style
   * @returns {FontFace[]}
   */
  ranked(style = {}) {
    if (this.faces.length === 0) throw new SvgError('no fonts are registered');
    const requested = normalizeFamilies(style.fontFamily ?? 'sans-serif');
    const weight = normalizeWeight(style.fontWeight ?? 400);
    const fontStyle = normalizeStyle(style.fontStyle ?? 'normal');
    /** @type {FontFace[]} */
    const ranked = [];

    for (const family of requested) {
      const pool = this.faces.filter((face) => faceMatchesFamily(face, family));
      if (pool.length === 0) continue;
      pool.sort((a, b) => faceScore(a, weight, fontStyle) - faceScore(b, weight, fontStyle));
      for (const face of pool) if (!ranked.includes(face)) ranked.push(face);
    }
    if (ranked.length === 0) {
      const pool = this.faces.slice().sort(
        (a, b) => faceScore(a, weight, fontStyle) - faceScore(b, weight, fontStyle));
      for (const face of pool) ranked.push(face);
    }
    return ranked;
  }

  /**
   * Best face for a style, ignoring glyph coverage.
   * @param {object} style
   * @returns {FontFace}
   */
  select(style = {}) {
    const first = this.ranked(style)[0];
    return first ?? this.defaultFace;
  }

  /**
   * Best face that actually contains a code point.
   * @param {object} style
   * @param {number} codePoint
   * @returns {{face:FontFace, glyphID:number}}
   */
  faceForCodePoint(style, codePoint) {
    for (const face of this.ranked(style)) {
      const glyphID = face.font.glyphForCodePoint(codePoint);
      if (glyphID !== 0) return { face, glyphID };
    }
    throw new SvgError(`font has no glyph for U+${codePoint.toString(16).toUpperCase()}`);
  }
}

/**
 * Lay out a `<text>` subtree.
 *
 * @param {import('./parse.js').SvgElement} element the outer `<text>` element
 * @param {{
 *   fonts: FontCollection,
 *   style?: object,
 *   parentStyle?: object,
 *   styleContext?: {styleRules?:Array<object>, viewport?:{width:number, height:number},
 *                  rootFontSize?:number, currentColor?:object},
 * }} options
 * @returns {{runs: Array<{element:any, style:object, segments:Array<object>, text:string}>,
 *            glyphs: Array<object>, chunks: Array<object>}}
 */
export function layoutText(element, options) {
  if (!options || !(options.fonts instanceof FontCollection)) {
    throw new SvgError('layoutText requires a FontCollection');
  }
  const context = options.styleContext ?? {};
  const rootStyle = options.style ?? styleFor(element,
    options.parentStyle ?? initialStyle(context), context);
  if (rootStyle.display === 'none') return { runs: [], glyphs: [], chunks: [] };

  const builder = new TextBuilder(options.fonts, context);
  walkText(element, rootStyle, builder, true);
  builder.finish();
  return builder.result();
}

/** @param {string|Uint8Array|ArrayBuffer} input @param {object} [options] */
export function createFontCollection(input, options = {}) {
  const collection = new FontCollection();
  const list = Array.isArray(input) ? input : [{ font: input, ...options }];
  for (const item of list) {
    collection.add(item.font ?? item, item);
  }
  return collection;
}

class TextBuilder {
  /**
   * @param {FontCollection} fonts
   * @param {object} context
   */
  constructor(fonts, context) {
    this.fonts = fonts;
    this.context = context;
    /** @type {object[]} */
    this.glyphs = [];
    /** @type {Array<{startIndex:number, anchor:string}>} */
    this.chunks = [];
    this.cursor = { x: 0, y: 0 };
    /** @type {{style:object, element:any}|null} */
    this.pendingSpace = null;
    /** @type {{startIndex:number, anchor:string}|null} */
    this.chunk = null;
  }

  /** @param {string} anchor */
  startChunk(anchor) {
    if (this.chunk) {
      const trimmed = trimTrailingSpaces(this.glyphs, this.chunk.startIndex);
      this.cursor.x -= trimmed;
    }
    this.pendingSpace = null;
    this.chunk = { startIndex: this.glyphs.length, anchor: normalizeAnchor(anchor) };
    this.chunks.push(this.chunk);
  }

  /** @param {object} style */
  ensureChunk(style) {
    if (!this.chunk) this.startChunk(style.textAnchor ?? 'start');
    return this.chunk;
  }

  /**
   * @param {number} codePoint
   * @param {object} style
   * @param {any} element
   * @param {boolean} [preserve]
   */
  place(codePoint, style, element, preserve = false) {
    this.ensureChunk(style);
    let face;
    let glyphID;
    try {
      const match = this.fonts.faceForCodePoint(style, codePoint);
      face = match.face;
      glyphID = match.glyphID;
    } catch (error) {
      if (!isCollapsibleSpace(codePoint)) throw atElement(error, element);
      face = this.fonts.select(style);
      glyphID = 0;
    }
    const fontScale = style.fontSize / face.font.unitsPerEm;
    const advance = (glyphID === 0 ? style.fontSize * 0.25 : face.font.advanceWidth(glyphID) * fontScale) +
      style.letterSpacing;
    this.glyphs.push({
      codePoint,
      glyphID,
      face,
      fontScale,
      x: this.cursor.x,
      y: this.cursor.y,
      advance,
      style,
      element,
      isSpace: isCollapsibleSpace(codePoint),
      preserve,
      hidden: style.visibility !== 'visible',
    });
    this.cursor.x += advance;
  }

  finish() {
    if (this.chunk) {
      trimTrailingSpaces(this.glyphs, this.chunk.startIndex);
    }
    applyAnchors(this.glyphs, this.chunks);
  }

  result() {
    /** @type {Array<{element:any, style:object, segments:Array<object>, text:string}>} */
    const runs = [];
    /** @type {null|{element:any, style:object, segments:Array<object>, text:string}} */
    let current = null;
    for (const glyph of this.glyphs) {
      if (glyph.hidden || glyph.glyphID === 0) continue;
      if (!current || current.style !== glyph.style) {
        current = { element: glyph.element, style: glyph.style, segments: [], text: '' };
        runs.push(current);
      }
      current.text += String.fromCodePoint(glyph.codePoint);
      appendGlyphSegments(current.segments, glyph);
    }
    return { runs, glyphs: this.glyphs, chunks: this.chunks };
  }
}

/**
 * @param {import('./parse.js').SvgElement} element
 * @param {object} style
 * @param {TextBuilder} builder
 * @param {boolean} isRoot
 */
function walkText(element, style, builder, isRoot) {
  if (style.display === 'none') return;
  const context = builder.context;
  const viewport = context.viewport ?? { width: 300, height: 150 };
  const lengthContext = (axis) => ({
    fontSize: style.fontSize,
    viewport,
    rootFontSize: context.rootFontSize ?? 16,
    axis,
  });

  const xList = coordinateList(element.getAttribute('x'), 'x', lengthContext('x'));
  const yList = coordinateList(element.getAttribute('y'), 'y', lengthContext('y'));
  const dxList = coordinateList(element.getAttribute('dx'), 'x', lengthContext('x'));
  const dyList = coordinateList(element.getAttribute('dy'), 'y', lengthContext('y'));

  if (isRoot) {
    builder.cursor.x = xList[0] ?? 0;
    builder.cursor.y = yList[0] ?? 0;
    builder.cursor.x += dxList[0] ?? 0;
    builder.cursor.y += dyList[0] ?? 0;
    builder.startChunk(style.textAnchor ?? 'start');
  } else if (element.getAttribute('x') !== null || element.getAttribute('y') !== null) {
    builder.startChunk(style.textAnchor ?? 'start');
    if (xList[0] !== undefined) builder.cursor.x = xList[0];
    if (yList[0] !== undefined) builder.cursor.y = yList[0];
    builder.cursor.x += dxList[0] ?? 0;
    builder.cursor.y += dyList[0] ?? 0;
  } else {
    builder.cursor.x += dxList[0] ?? 0;
    builder.cursor.y += dyList[0] ?? 0;
  }

  let listIndex = 1;
  for (const node of element.childNodes) {
    if (node.nodeType === 3) {
      const text = node.data;
      for (const character of text) {
        const codePoint = character.codePointAt(0);
        if (xList[listIndex] !== undefined || yList[listIndex] !== undefined) {
          builder.startChunk(style.textAnchor ?? 'start');
          if (xList[listIndex] !== undefined) builder.cursor.x = xList[listIndex];
          if (yList[listIndex] !== undefined) builder.cursor.y = yList[listIndex];
        }
        builder.cursor.x += dxList[listIndex] ?? 0;
        builder.cursor.y += dyList[listIndex] ?? 0;
        listIndex++;
        processCharacter(codePoint, style, element, builder);
      }
      continue;
    }
    if (node.nodeType !== 1) continue;
    if (node.localName === 'title' || node.localName === 'desc' ||
        node.localName === 'metadata') {
      continue;
    }
    if (node.lowerName !== 'tspan' && node.lowerName !== 'a') {
      throw atElement(new Error(
        `unsupported <${node.localName}> inside <${element.localName}>`), node);
    }
    if (node.localName !== node.lowerName) {
      throw atElement(new Error(
        `SVG element <${node.localName}> must be spelled <${node.lowerName}>`), node);
    }
    const childStyle = styleFor(node, style, context);
    walkText(node, childStyle, builder, false);
  }
}

/**
 * @param {number} codePoint
 * @param {object} style
 * @param {any} element
 * @param {TextBuilder} builder
 */
function processCharacter(codePoint, style, element, builder) {
  if (style.xmlSpace === 'preserve') {
    if (isWhitespace(codePoint)) {
      builder.place(0x20, style, element, true);
    } else {
      builder.place(codePoint, style, element);
    }
    return;
  }
  if (isWhitespace(codePoint)) {
    const chunk = builder.chunk;
    if (chunk && builder.glyphs.length > chunk.startIndex) {
      builder.pendingSpace = { style, element };
    }
    return;
  }
  if (builder.pendingSpace) {
    const pending = builder.pendingSpace;
    builder.pendingSpace = null;
    builder.place(0x20, pending.style, pending.element);
  }
  builder.place(codePoint, style, element);
}

/**
 * Append one glyph's contours to a run as path segments in user space.
 * @param {Array<object>} out
 * @param {object} glyph
 */
function appendGlyphSegments(out, glyph) {
  glyphToSegments(glyph.face, glyph.glyphID, glyph.x, glyph.y, glyph.fontScale, out);
}

/**
 * Append one glyph's outlines as path segments positioned at `x`/`y`
 * (baseline origin, y down) in user space. Shared with the HTML renderer.
 * @param {import('../font/index.js').Font} face
 * @param {number} glyphID
 * @param {number} x @param {number} y @param {number} fontScale
 * @param {Array<object>} out
 */
export function glyphToSegments(face, glyphID, x, y, fontScale, out) {
  if (glyphID === 0) return;
  let contours;
  try {
    contours = face.font.glyph(glyphID).contours;
  } catch (error) {
    throw new SvgError(`unreadable glyph outline ${glyphID}: ${error.message}`);
  }
  const matrix = [
    fontScale, 0,
    0, -fontScale,
    x, y,
  ];
  for (const contour of contours) {
    appendContourSegments(contour, matrix, out);
  }
}

/**
 * @param {Array<{x:number, y:number, onCurve:boolean}>} contour
 * @param {number[]} matrix
 * @param {Array<object>} out
 */
function appendContourSegments(contour, matrix, out) {
  const count = contour.length;
  if (count === 0) return;
  const first = contour[0];
  const last = contour[count - 1];
  /** @type {{x:number, y:number, onCurve?:boolean}} */
  let start;
  let index;
  let limit;
  if (first.onCurve) {
    start = first;
    index = 1;
    limit = count;
  } else if (last.onCurve) {
    start = last;
    index = 0;
    limit = count - 1;
  } else {
    start = midpoint(first, last);
    index = 0;
    limit = count;
  }
  const origin = applyMatrix(matrix, start);
  out.push({ type: 'M', x: origin.x, y: origin.y });

  while (index < limit) {
    const point = contour[index];
    if (point.onCurve) {
      const target = applyMatrix(matrix, point);
      out.push({ type: 'L', x: target.x, y: target.y });
      index++;
      continue;
    }
    const next = contour[(index + 1) % count];
    const control = applyMatrix(matrix, point);
    if (next.onCurve) {
      const target = applyMatrix(matrix, next);
      out.push({ type: 'Q', x1: control.x, y1: control.y, x: target.x, y: target.y });
      index += 2;
    } else {
      const end = midpoint(point, next);
      const target = applyMatrix(matrix, end);
      out.push({ type: 'Q', x1: control.x, y1: control.y, x: target.x, y: target.y });
      index++;
    }
  }
  out.push({ type: 'Z' });
}

/** @param {Point} a @param {Point} b */
function midpoint(a, b) {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/**
 * @param {object[]} glyphs
 * @param {number} startIndex
 * @returns {number} total advance removed
 */
function trimTrailingSpaces(glyphs, startIndex) {
  let end = glyphs.length;
  let advance = 0;
  while (end > startIndex && glyphs[end - 1].isSpace && !glyphs[end - 1].preserve) {
    advance += glyphs[end - 1].advance;
    end--;
  }
  if (end < glyphs.length) glyphs.length = end;
  return advance;
}

/**
 * @param {object[]} glyphs
 * @param {Array<{startIndex:number, anchor:string}>} chunks
 */
function applyAnchors(glyphs, chunks) {
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const end = i + 1 < chunks.length ? chunks[i + 1].startIndex : glyphs.length;
    if (chunk.anchor === 'start' || end <= chunk.startIndex) continue;
    let width = 0;
    for (let j = chunk.startIndex; j < end; j++) width += glyphs[j].advance;
    const shift = chunk.anchor === 'middle' ? -width / 2 : -width;
    for (let j = chunk.startIndex; j < end; j++) glyphs[j].x += shift;
  }
}

/**
 * Turn an SVG length list into user-unit numbers.
 * @param {string|null} value
 * @param {'x'|'y'} axis
 * @param {object} context
 * @returns {number[]}
 */
function coordinateList(value, axis, context) {
  if (value === null || value.trim() === '') return [];
  const parts = value.trim().split(/(?:\s*,\s*|\s+)/).filter((part) => part !== '');
  return parts.map((part) => parseLength(part, context, `${axis} coordinate`));
}

/** @param {number} codePoint */
function isWhitespace(codePoint) {
  return codePoint === 0x20 || codePoint === 0x09 || codePoint === 0x0a || codePoint === 0x0d;
}

/** @param {number} codePoint */
function isCollapsibleSpace(codePoint) {
  return codePoint === 0x20;
}

/** @param {string} value */
function normalizeAnchor(value) {
  const lower = String(value ?? 'start').trim().toLowerCase();
  if (lower !== 'start' && lower !== 'middle' && lower !== 'end') {
    throw new SvgError(`unsupported text-anchor "${value}"`);
  }
  return lower;
}

/** @param {string|string[]} families */
function normalizeFamilies(families) {
  const list = Array.isArray(families) ? families : String(families).split(',');
  return list
    .map((family) => String(family).trim().replace(/^["']|["']$/g, '').toLowerCase())
    .filter((family) => family !== '');
}

/** @param {string|number} weight */
function normalizeWeight(weight) {
  if (typeof weight === 'number') return weight;
  const text = String(weight ?? 'normal').trim().toLowerCase();
  if (text === 'normal') return 400;
  if (text === 'bold') return 700;
  const value = Number(text);
  if (!Number.isFinite(value)) throw new SvgError(`invalid font weight "${weight}"`);
  return value;
}

/** @param {string} style */
function normalizeStyle(style) {
  const text = String(style ?? 'normal').trim().toLowerCase();
  if (!['normal', 'italic', 'oblique'].includes(text)) {
    throw new SvgError(`unsupported font style "${style}"`);
  }
  return text;
}

/** @param {string|null} subfamily */
function subfamilyStyle(subfamily) {
  const text = String(subfamily ?? '').toLowerCase();
  if (text.includes('italic')) return 'italic';
  if (text.includes('oblique')) return 'oblique';
  return 'normal';
}

/** @param {string|null} subfamily */
function subfamilyWeight(subfamily) {
  const text = String(subfamily ?? '').toLowerCase();
  if (text.includes('thin')) return 100;
  if (text.includes('extralight') || text.includes('extra light')) return 200;
  if (text.includes('light')) return 300;
  if (text.includes('medium')) return 500;
  if (text.includes('semibold') || text.includes('semi bold')) return 600;
  if (text.includes('extrabold') || text.includes('extra bold')) return 800;
  if (text.includes('black') || text.includes('heavy')) return 900;
  if (text.includes('bold')) return 700;
  return 400;
}

/** @param {FontFace} face @param {string} family */
function faceMatchesFamily(face, family) {
  if (face.families.includes(family)) return true;
  if (face.generics.includes(family)) return true;
  if (GENERIC_FAMILIES.has(family) && face.families.includes(family)) return true;
  return false;
}

/**
 * @param {FontFace} face
 * @param {number} weight
 * @param {string} fontStyle
 */
function faceScore(face, weight, fontStyle) {
  const styleScore = face.style === fontStyle
    ? 0
    : (ITALIC_STYLES.has(face.style) && ITALIC_STYLES.has(fontStyle) ? 1 : 100);
  return styleScore * 10000 + weightScore(face.weight, weight);
}

/**
 * CSS font-weight fallback preference.
 * @param {number} available
 * @param {number} requested
 */
function weightScore(available, requested) {
  if (available === requested) return 0;
  if (requested >= 400 && requested <= 500) {
    if (available > requested && available <= 500) return available - requested;
    if (available > 500) return 1000 + (available - requested);
    return 2000 + (requested - available);
  }
  if (requested < 400) {
    if (available < requested) return requested - available;
    return 1000 + (available - requested);
  }
  if (available > requested) return available - requested;
  return 1000 + (requested - available);
}


