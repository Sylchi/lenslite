/**
 * Paints a laid-out box tree onto a `Surface`.
 *
 * Paint order is document order: a box fills its background, draws its solid
 * border sides, then renders its inline lines and recurses into child blocks.
 * `opacity < 1` isolates the element into a group: the subtree paints into an
 * offscreen surface that composites once, matching CSS group semantics.
 *
 * Widget painters call into this painter (never the surface directly) so
 * group translation and compositing stay in one place.
 */

import {
  failAtElement,
  Surface,
  strokeContours,
  transformContours,
} from '../svg/index.js';
import { paintGlyphRun } from './text.js';
import { WIDGETS } from './form.js';

export class Painter {
  /**
   * @param {Surface} surface
   * @param {{measure: import('./text.js').TextMeasure, resources?:Map<any,any>}} tools
   */
  constructor(surface, tools) {
    this.surface = surface;
    this.tools = tools;
    /** @type {Array<{x:number, y:number}>} */
    this.stack = [];
  }

  /** Current paint origin: (0,0) on the page surface. */
  get origin() {
    return this.stack[this.stack.length - 1] ?? { x: 0, y: 0 };
  }

  /**
   * Paint a whole laid-out document.
   * @param {object} box root box from `layoutDocument()`
   */
  paint(box) {
    this.paintFragment(box);
  }

  /**
   * Paint one box: widget leaves dispatch to `lib/render/form.js`, blocks
   * build the background/border/content sandwich.
   * @param {object} box
   */
  paintFragment(box) {
    if (box.widget) {
      const spec = WIDGETS[box.widget];
      if (!spec) failAtElement(`no widget painter for "${box.widget}"`, box.element);
      spec.paint(this, box, this.tools);
      return;
    }
    const opacity = box.style.opacity ?? 1;
    if (opacity < 1) {
      this.paintGroup(box, opacity);
      return;
    }
    this.paintBoxContent(box);
  }

  /**
   * Paint a block box: background, border rects, then children in order.
   * @param {object} box
   */
  paintBoxContent(box) {
    const style = box.style;
    const [borderTop, borderRight, borderBottom, borderLeft] =
      style.borderWidth ?? [0, 0, 0, 0];
    if (style.background) {
      this.fillRect(box.x + borderLeft, box.y + borderTop,
        Math.max(0, box.width - borderLeft - borderRight),
        Math.max(0, box.height - borderTop - borderBottom),
        style.background);
    }
    this.paintBorder(box);

    for (const child of box.blocks ?? []) this.paintFragment(child);
    for (const line of box.lines ?? []) {
      for (const item of line.items) {
        if (item.type === 'widget') {
          this.paintFragment(item.box);
          continue;
        }
        if (item.type !== 'text') continue;
        // item.x is relative to the line's content edge; baseline is absolute
        this.paintText(item.text, line.baseX + item.x, line.baseline,
          item.style, item.style.color, Number.POSITIVE_INFINITY, item.element);
      }
    }
  }

  /**
   * Solid border sides; any other border style is rejected earlier by
   * `lib/render/style.js`, which leaves 'none'/'hidden' as the only values.
   * @param {object} box
   */
  paintBorder(box) {
    const style = box.style;
    const widths = style.borderWidth ?? [0, 0, 0, 0];
    if (!widths.some((width) => width > 0)) return;
    const borderStyle = style.borderStyle ?? 'none';
    if (borderStyle === 'none' || borderStyle === 'hidden') return;
    if (borderStyle !== 'solid') {
      failAtElement(`border-style "${borderStyle}" is not supported`,
        style.element ?? box.element);
    }
    const [top, right, bottom, left] = widths;
    const color = style.borderColor;
    if (!color) return;
    this.fillRect(box.x, box.y, box.width, top, color);
    this.fillRect(box.x + box.width - right, box.y + top,
      right, Math.max(0, box.height - top - bottom), color);
    this.fillRect(box.x, box.y + box.height - bottom, box.width, bottom, color);
    this.fillRect(box.x, box.y + top, left,
      Math.max(0, box.height - top - bottom), color);
  }

  /**
   * Group isolation for `opacity < 1`: subtree paints into a local surface
   * that composites onto the page once.
   * @param {object} box @param {number} opacity
   */
  paintGroup(box, opacity) {
    const page = this.surface;
    const ox = Math.max(0, Math.ceil(box.x - (box.style.borderWidth?.[3] ?? 0)));
    const oy = Math.max(0, Math.ceil(box.y - (box.style.borderWidth?.[0] ?? 0)));
    const width = Math.max(1, Math.ceil(box.x - ox + box.width));
    const height = Math.max(1, Math.ceil(box.y - oy + box.height));
    const local = new Surface(width, height);
    this.surface = local;
    this.stack.push({ x: ox, y: oy });
    this.paintBoxContent(box);
    this.stack.pop();
    this.surface = page;
    page.composite(local, opacity, { x: ox, y: oy });
  }

  /**
   * Fill contours on the active surface, resolving the origin stack.
   * @param {Array<object>} contours point contours in page coordinates
   * @param {object} color
   * @param {{opacity?:number}} [options]
   */
  fillContours(contours, color, options = {}) {
    const { x, y } = this.origin;
    const matrix = x === 0 && y === 0 ? null : [1, 0, 0, 1, -x, -y];
    const normalized = contours.map((contour) => (Array.isArray(contour)
      ? { points: contour, closed: true } : contour));
    this.surface.fillContours(
      matrix ? transformContours(normalized, matrix) : normalized, color, options);
  }

  /**
   * Stroke point contours and fill the outline.
   * @param {Array<Array<{x:number, y:number}>>} contours
   * @param {object} color
   * @param {number} [lineWidth]
   * @param {'butt'|'round'|'square'} [linecap]
   * @param {boolean} [closed]
   */
  fillStroke(contours, color, lineWidth = 1, linecap = 'butt', closed = false) {
    const outline = strokeContours(
      contours.map((points) => ({ points, closed })),
      { width: lineWidth, linecap, linejoin: 'round' });
    if (outline.length === 0) return;
    this.fillContours(outline, color);
  }

  /**
   * Fill an axis-aligned rectangle on the active surface.
   * @param {number} x @param {number} y @param {number} width @param {number} height
   * @param {object} color @param {number} [opacity]
   */
  fillRect(x, y, width, height, color, opacity = 1) {
    if (width <= 0 || height <= 0) return;
    const { x: originX, y: originY } = this.origin;
    this.surface.fillRect(x - originX, y - originY, width, height, color,
      { opacity });
  }

  /**
   * Paint a text run. Faces resolve through the shared measure cache; a
   * missing text glyph throws with the source element (same rule as the SVG
   * renderer). `maxWidth` truncates the run, which is how widget labels and
   * field values clip.
   * @param {string} text
   * @param {number} x page-space x of the first glyph
   * @param {number} baseline page-space baseline y
   * @param {object} style {fontSize, fontWeight, fontFamily, fontStyle, letterSpacing}
   * @param {object} color
   * @param {number} [maxWidth]
   * @param {any} [element] source node for located errors
   */
  paintText(text, x, baseline, style, color,
    maxWidth = Number.POSITIVE_INFINITY, element = null) {
    if (text === '') return;
    let glyphs;
    try {
      glyphs = resolveGlyphs(this.tools.measure, style, text);
    } catch (error) {
      if (error instanceof SvgError && error.element === undefined && element) {
        throw new SvgError(error.message,
          { element, line: element.line, column: element.column });
      }
      throw error;
    }
    let runX = 0;
    for (let i = 0; i < glyphs.length; i++) {
      if (runX + glyphs[i].advance > maxWidth) {
        glyphs.length = i;
        break;
      }
      runX += glyphs[i].advance;
    }
    if (glyphs.length === 0) return;
    const { x: originX, y: originY } = this.origin;
    paintGlyphRun(this.surface, {
      glyphs,
      color,
      x: x - originX,
      baseline: baseline - originY,
    });
  }
}

/**
 * Resolve glyph faces/advances for a text run into paint-ready records.
 * @param {import('./text.js').TextMeasure} measure
 * @param {object} style @param {string} text
 */
function resolveGlyphs(measure, style, text) {
  const glyphs = [];
  for (const character of text) {
    const codePoint = character.codePointAt(0);
    const { face, glyphID } = measure.faceFor(style, codePoint);
    const fontScale = style.fontSize / face.font.unitsPerEm;
    glyphs.push({
      codePoint,
      glyphID,
      face,
      fontScale,
      x: 0,
      advance: face.font.advanceWidth(glyphID) * fontScale + style.letterSpacing,
    });
  }
  let cursor = 0;
  for (const glyph of glyphs) {
    glyph.x = cursor;
    cursor += glyph.advance;
  }
  return glyphs;
}
