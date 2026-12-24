/**
 * Mini block/inline flow layout for the HTML renderer.
 *
 * Produces a box tree from the DOM: block containers stack vertically with
 * margins/padding/borders; inline content (text runs and widget boxes) wraps
 * greedily into lines. There is deliberately no margin collapsing, no floats
 * and no tables — layout-affecting declarations the engine cannot honor fail
 * loudly (see `lib/render/style.js`).
 *
 * Coordinates are absolute px from the page origin; box `width`/`height` are
 * border-box values. Widget boxes are leaves whose chrome is painted by
 * `lib/render/form.js`. Text items store plain text; glyph faces are resolved
 * at paint time through the same `TextMeasure` cache.
 */

import {
  SvgError,
  failAtElement,
} from '../svg/index.js';
import { StyleResolver } from '../css/index.js';
import {
  typedStyle,
  documentSheets,
  normalizeSheets,
  WIDGET_TAGS,
} from './style.js';
import { TextMeasure, splitWhitespace } from './text.js';
import { widgetKind, WIDGETS } from './form.js';

const MAX_DEPTH = 64;

/**
 * Lay out a document (from `parseHtml(...).documentElement`) into a box tree.
 * `<style>` rules inside the document participate automatically.
 * @param {any} root
 * @param {{width:number, height?:number, fonts:import('../svg/index.js').FontCollection,
 *          sheets?:Array<object|string>, resources?:Map<any,any>}} options
 * @returns {object} the root Box
 */
export function layoutDocument(root, options) {
  const fonts = options.fonts;
  if (!fonts || typeof fonts.ranked !== 'function') {
    throw new SvgError('layout requires a FontCollection');
  }
  if (!(Number(options.width) >= 1)) {
    throw new SvgError('page width must be positive');
  }
  const tools = {
    measure: new TextMeasure(fonts, { relaxed: options.relaxedCss === true }),
    resources: options.resources || new Map(),
  };
  const context = {
    viewport: { width: options.width, height: options.height ?? 600 },
    rootFontSize: 16,
    relaxedCss: options.relaxedCss === true,
  };
  const sheets = [
    ...normalizeSheets(options.sheets ?? []),
    ...documentSheets(root),
  ];
  const resolver = new StyleResolver(sheets);
  const inner = { resolver, tools, context };
  const box = layoutBlock(root, null, 0, 0, options.width, inner, 0);
  return { box, tools };
}

/**
 * Lay out one block-level element and everything inside it.
 * @param {any} element
 * @param {object|null} parentStyle typed parent style
 * @param {number} outerX border-box x
 * @param {number} outerY border-box top edge
 * @param {number} availableWidth parent content-box width
 * @param {object} inner {resolver, tools, context}
 * @param {number} depth
 * @returns {object} Box
 */
function layoutBlock(element, parentStyle, outerX, outerY, availableWidth,
  inner, depth) {
  if (depth > MAX_DEPTH) {
    failAtElement(`nesting exceeds ${MAX_DEPTH} levels`, element);
  }
  if (element.nodeType === 1 && element.localName === 'style') {
    throw new SvgError('<style> must not reach the block layouter');
  }
  const { resolver, tools, context } = inner;
  const style = typedStyle(element, parentStyle, resolver, context);
  if (style.visibility !== 'visible') {
    return hiddenBox(element, style, outerX, outerY, availableWidth);
  }

  const border = style.borderWidth;
  const padding = style.padding;
  const chrome = border[1] + padding[1] + border[3] + padding[3];
  const width = style.width !== null
    ? style.width
    : Math.max(0, availableWidth - style.margin[1] - chrome - style.margin[3]);
  const contentX = outerX + style.margin[3] + border[3] + padding[3];
  let cursorY = outerY + style.margin[0] + border[0] + padding[0];
  const contentWidth = Math.max(0, width - chrome);

  /** @type {Box} */
  const box = {
    element,
    kind: 'block',
    x: outerX + style.margin[3],
    y: outerY + style.margin[0],
    width,
    height: 0,
    style,
    blocks: [],
    lines: [],
  };

  let inlineRun = [];
  const flushInline = () => {
    if (inlineRun.length === 0) return;
    const { lines, totalHeight } = layoutInlineRun(inlineRun, contentX, cursorY,
      contentWidth, inner, depth + 1, style);
    for (const line of lines) box.lines.push(line);
    cursorY += totalHeight;
    inlineRun = [];
  };

  for (const node of element.childNodes) {
    if (node.nodeType === 3) {
      inlineRun.push(node);
      continue;
    }
    if (node.nodeType !== 1 || isNeverRendered(node)) continue;
    const childStyle = typedStyle(node, style, resolver, context);
    if (childStyle.display === 'none') continue;
    if (childStyle.display === 'block') {
      flushInline();
      const child = layoutBlock(node, style, contentX,
        cursorY + childStyle.margin[0], contentWidth, inner, depth + 1);
      box.blocks.push(child);
      cursorY = child.y + child.height + childStyle.margin[2];
      continue;
    }
    inlineRun.push(node);
  }
  flushInline();

  const contentHeight = cursorY - (outerY + style.margin[0] + border[0] +
    padding[0]);
  const declared = style.height ?? 0;
  box.height = Math.max(declared, contentHeight) + border[0] + padding[0] +
    border[2] + padding[2];
  return box;
}

/** @param {any} node */
function isNeverRendered(node) {
  if (node.nodeType !== 1) return true;
  return ['script', 'style', 'head', 'link', 'meta', 'title', 'template',
    'noscript', 'base'].includes(node.localName);
}

/** @param {any} element @returns {object} a zero-height placeholder box */
function hiddenBox(element, style, x, y, width) {
  return {
    element,
    kind: 'block',
    x,
    y,
    width,
    height: 0,
    style,
    blocks: [],
    lines: [],
  };
}

/**
 * Lay out consecutive inline nodes into wrapped lines.
 * @param {Array<any>} nodes
 * @param {number} x content-box left
 * @param {number} y content-box top
 * @param {number} maxWidth
 * @param {object} inner {resolver, tools, context}
 * @param {number} depth
 * @param {object} ownerStyle typed style of the containing block
 * @returns {{lines: Array<object>, totalHeight: number}}
 */
function layoutInlineRun(nodes, x, y, maxWidth, inner, depth, ownerStyle) {
  const { tools, resolver, context } = inner;
  const baseX = x;
  /** @type {Array<object>} */
  const lines = [];

  let lineY = y;
  let runX = 0;
  /** @type {Array<object>} */
  let atoms = [];
  let lineAscent = 0;
  let lineDescent = 0;
  /** @type {{width:number, style:object, element:any}|null} */
  let pendingSpace = null;

  const flush = () => {
    if (atoms.length > 0) {
      const baseline = lineY + lineAscent;
      const align = ownerStyle.textAlign;
      const offset = align === 'center'
        ? Math.max(0, (maxWidth - runX) / 2)
        : (align === 'right' || align === 'end')
          ? Math.max(0, maxWidth - runX)
          : 0;
      for (const item of atoms) {
        item.x += offset;
        if (item.type === 'widget') {
          item.box.x = baseX + item.x;
          item.box.y = baseline + widgetDescent(item.box) - item.box.height;
        }
      }
      const line = {
        y: lineY,
        baseX,
        baseline,
        height: Math.max(lineAscent + lineDescent, 1),
        items: atoms,
      };
      lines.push(line);
      lineY += line.height;
    }
    atoms = [];
    pendingSpace = null;
    runX = 0;
    lineAscent = 0;
    lineDescent = 0;
  };

  /**
   * @param {{type:'text'|'widget'|'break', text?:string, style:object,
   *          element:any, box?:object, isSpace?:boolean}} token
   */
  const place = (token) => {
    if (token.type === 'break') {
      if (atoms.length === 0) {
        lineY += tools.measure.metrics(token.style).line;
      } else {
        flush();
      }
      return;
    }
    let width;
    if (token.type === 'widget') {
      width = token.box.width;
    } else {
      width = tools.measure.width(token.text, token.style);
    }
    const startX = runX + (pendingSpace?.width ?? 0);
    if (startX + width > maxWidth && runX > 0) {
      flush();
      token.x = 0;
    } else if (pendingSpace) {
      runX += pendingSpace.width;
      pendingSpace = null;
      token.x = runX;
    } else {
      token.x = runX;
    }
    if (token.type === 'widget') {
      /* the widget's baseline sits `widgetDescent` px above its bottom */
      const descent = widgetDescent(token.box);
      lineAscent = Math.max(lineAscent, token.box.height - descent);
      lineDescent = Math.max(lineDescent, descent);
    } else {
      const metrics = tools.measure.metrics(token.style);
      const lineHeight = token.style.lineHeight ?? metrics.line;
      const halfLeading = (lineHeight - (metrics.ascent + metrics.descent)) / 2;
      lineAscent = Math.max(lineAscent, metrics.ascent + halfLeading);
      lineDescent = Math.max(lineDescent, metrics.descent + halfLeading);
    }
    token.width = width;
    runX += width;
    atoms.push(token);
  };

  /**
   * @param {any} node
   * @param {object} style
   */
  const visit = (node, style) => {
    if (node.nodeType === 3) {
      const preserve = style.whiteSpace === 'pre';
      if (!preserve && style.whiteSpace !== 'normal' && !context.relaxedCss) {
        failAtElement(`white-space "${style.whiteSpace}" is not supported`, node);
      }
      let data = node.data;
      // HTML drops a single newline immediately after <pre>
      if (preserve && node.previousSibling === null &&
        node.parentNode?.localName === 'pre' && data.startsWith('\n')) {
        data = data.slice(1);
      }
      for (const token of splitWhitespace(data, preserve)) {
        if (token.newline) {
          place({ type: 'break', element: node, style });
          continue;
        }
        if (token.space && !preserve) {
          if (atoms.length > 0 || runX > 0 || pendingSpace !== null) {
            pendingSpace = {
              width: tools.measure.width(' ', style),
              style,
              element: node,
            };
          }
          continue;
        }
        place({ type: 'text', text: token.text, style, element: node,
          width: undefined });
        continue;
      }
      return;
    }
    if (node.nodeType !== 1) return;
    const innerStyle = typedStyle(node, style, resolver, context);
    if (innerStyle.display === 'none') return;
    if (innerStyle.display === 'block' && !context.relaxedCss) {
      failAtElement('block display inside inline flow is not supported',
        node);
    }
    if (!WIDGET_TAGS.has(node.localName) && !context.relaxedCss) {
      rejectInlineDecoration(node, innerStyle);
    }
    if (node.localName === 'br') {
      place({ type: 'break', element: node, style: innerStyle });
      return;
    }
    const kind = WIDGET_TAGS.has(node.localName) ? widgetKind(node) : null;
    if (kind !== null) {
      const boxWidget = makeWidgetBox(node, kind, innerStyle, tools);
      place({ type: 'widget', box: boxWidget, element: node, style: innerStyle });
      return;
    }
    for (const child of node.childNodes) visit(child, innerStyle);
  };

  for (const node of nodes) visit(node, ownerStyle);
  flush();

  let totalHeight = 0;
  for (const line of lines) totalHeight += line.height;
  return { lines, totalHeight };
}

/** Extra rune of descent a widget needs so its base sits below baseline. */
function widgetDescent(box) {
  switch (box.widget) {
    case 'checkbox': case 'radio': return 4;
    case 'range': return 6;
    default: return 3;
  }
}

/** Inline elements cannot carry margin/padding/border in the mini engine. */
function rejectInlineDecoration(element, style) {
  if (style.margin.some((value) => value !== 0) ||
    style.padding.some((value) => value !== 0) ||
    style.borderWidth.some((value) => value !== 0)) {
    failAtElement(
      'inline elements cannot have margin/padding/border in the mini flow engine',
      element);
  }
}

/**
 * Create a widget box with an absolute position within `line`.
 * @param {any} element
 * @param {string} kind
 * @param {object} style
 * @param {{measure: import('./text.js').TextMeasure, resources?:Map<any,any>}} tools
 * @returns {object} widget Box (leaf)
 */
function makeWidgetBox(element, kind, style, tools) {
  const spec = WIDGETS[kind];
  if (!spec) failAtElement(`no widget painter for "${kind}"`, element);
  const measured = spec.measure(element, style, tools);
  if (style.opacity !== 1) {
    failAtElement('opacity on form controls is not supported', element);
  }
  return {
    element,
    kind,
    /* x/y assigned when the line is placed */
    x: 0,
    y: 0,
    width: style.width ?? measured.width,
    height: measured.height,
    style,
    blocks: null,
    lines: null,
    widget: kind,
  };
}
