/**
 * Style resolution for the HTML renderer: UA widget defaults plus a bridge
 * from `lib/css` computed declarations to typed layout values (px lengths,
 * colors, border widths). A declaration that would silently mis-layout —
 * `float`, non-static `position`, unsupported `display` values — fails loudly
 * with the element so a broken page cannot masquerade as a render quirk.
 */

import {
  failAtElement,
  parseColor,
  clamp01,
} from '../svg/index.js';
import { StyleResolver } from '../css/index.js';

/**
 * Normalize a sheet list into the shape `StyleResolver` understands. Strings
 * are CSS text and are parsed by the resolver; parsed stylesheets and rule
 * arrays pass through. `undefined` becomes an empty list.
 * @param {string|Array<object|string>|undefined|null} sheets
 * @returns {Array<object|string>}
 */
export function normalizeSheets(sheets) {
  if (sheets === undefined || sheets === null) return [];
  return Array.isArray(sheets) ? [...sheets] : [sheets];
}

/**
 * Collect `<style>` element contents from a subtree in tree order. These
 * participate in the cascade alongside caller-supplied sheets.
 * @param {any} root
 * @returns {Array<string>}
 */
export function documentSheets(root) {
  /** @type {Array<string>} */
  const sheets = [];
  const visit = (node) => {
    for (const child of node.childNodes ?? []) {
      if (child.nodeType !== 1) continue;
      if (child.localName === 'style') {
        const text = child.textContent;
        if (typeof text === 'string' && text.trim() !== '') sheets.push(text);
        continue;
      }
      visit(child);
    }
  };
  visit(root);
  return sheets;
}

/** Font-size defaults in px from the browser UA table. */
export const UA_FONT_SIZES = new Map([
  ['h1', 32], ['h2', 24], ['h3', 18.72], ['h4', 16], ['h5', 13.28],
  ['h6', 10.72], ['big', 19.2], ['small', 13],
]);

/** UA default font weights (bold tags). */
export const UA_FONT_WEIGHTS = new Map([
  ['b', '700'], ['strong', '700'], ['th', '700'],
  ['h1', '700'], ['h2', '700'], ['h3', '700'], ['h4', '700'],
  ['h5', '700'], ['h6', '700'],
]);

/** UA default font styles (italic tags). */
export const UA_FONT_STYLES = new Map([
  ['i', 'italic'], ['em', 'italic'], ['cite', 'italic'], ['dfn', 'italic'],
  ['var', 'italic'], ['address', 'italic'],
]);

/** UA default margins in em: [top, right, bottom, left]. */
export const UA_MARGINS = new Map([
  ['body', [0.5, 0.5, 0.5, 0.5]],
  ['blockquote', [1, 0.66, 1, 0.66]],
  ['h1', [0.67, 0, 0.67, 0]],
  ['h2', [0.75, 0, 0.75, 0]],
  ['h3', [0.83, 0, 0.83, 0]],
  ['h4', [1, 0, 1, 0]],
  ['h5', [1, 0, 1, 0]],
  ['h6', [1.33, 0, 1.33, 0]],
  ['p', [1, 0, 1, 0]],
  ['pre', [1, 0, 1, 0]],
  ['ul', [1, 0, 1, 0]],
  ['ol', [1, 0, 1, 0]],
  ['figure', [1, 4.66, 1, 4.66]],
]);

/** UA default padding in em: [top, right, bottom, left]. */
export const UA_PADDING = new Map([
  ['ul', [0, 0, 0, 2.5]],
  ['ol', [0, 0, 0, 2.5]],
  ['dd', [0, 0, 0, 0]],
  ['fieldset', [0.35, 0.75, 0.6, 0.75]],
  ['cell', [0.08, 0.15, 0.08, 0.15]],
]);

/** UA borders: solid 1px frame drawn by the box painter. */
export const UA_BORDERS = new Map([
  ['fieldset', { width: 1, color: '#767676', style: 'solid' }],
  ['input', { width: 1, color: '#767676', style: 'solid' }],
  ['textarea', { width: 1, color: '#767676', style: 'solid' }],
]);

/** Tags that open a block formatting box in the mini flow engine. */
export const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'body', 'caption', 'dd',
  'details', 'dialog', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure',
  'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup',
  'hr', 'html', 'legend', 'li', 'main', 'menu', 'nav', 'ol', 'optgroup',
  'option', 'p', 'pre', 'section', 'summary', 'table', 'tbody', 'td', 'tfoot',
  'th', 'thead', 'tr', 'ul',
]);

/** Tags that participate in inline flow as opaque content. */
export const INLINE_TAGS = new Set([
  'a', 'abbr', 'acronym', 'b', 'bdi', 'bdo', 'big', 'br', 'cite', 'code',
  'data', 'datalist', 'del', 'dfn', 'em', 'font', 'i', 'ins', 'kbd', 'label',
  'mark', 'meter', 'output', 'progress', 'q', 'rb', 'rp', 'rt', 'ruby', 's',
  'samp', 'select', 'slot', 'small', 'span', 'strong', 'sub', 'sup', 'time',
  'tt', 'u', 'var',
]);

/** Widget tags: atomic inline boxes painted by `lib/render/form.js`. */
export const WIDGET_TAGS = new Set([
  'input', 'button', 'textarea', 'select', 'img', 'svg',
]);

/**
 * Default display for a tag. Unknown tags render nothing (CSS-wise a valid
 * choice) instead of guessing a box they cannot lay out.
 * @param {any} element
 * @returns {'block'|'inline'|'none'}
 */
export function displayOf(element) {
  const tag = element.localName;
  if (BLOCK_TAGS.has(tag)) return 'block';
  if (WIDGET_TAGS.has(tag) || INLINE_TAGS.has(tag)) return 'inline';
  return 'none';
}

/**
 * Parse a CSS length to px. Percent, `auto` and exotic units fail loudly.
 * @param {string} raw
 * @param {number} fontSize font context for `em`
 * @param {{rootFontSize?:number}} [context]
 * @param {any} [element]
 */
export function parseLength(raw, fontSize, context = {}, element = null) {
  const rootFontSize = context.rootFontSize ?? fontSize;
  const text = String(raw).trim();
  if (text === '') {
    if (element) failAtElement('empty length', element);
    return 0;
  }
  if (text === '0') return 0;
  if (/^-?[\d.]+(?:px|em|rem|pt|pc|in|cm|mm|q)$/i.test(text)) {
    const value = Number(text.replace(/[a-z]+$/i, ''));
    if (/px$/i.test(text)) return value;
    if (/em$/i.test(text)) return value * fontSize;
    if (/rem$/i.test(text)) return value * rootFontSize;
    if (/pt$/i.test(text)) return value * 96 / 72;
    if (/pc$/i.test(text)) return value * 16;
    if (/in$/i.test(text)) return value * 96;
    if (/cm$/i.test(text)) return value * 96 / 2.54;
    if (/mm$/i.test(text)) return value * 96 / 25.4;
    return value * 96 / 101.6; // q
  }
  if (context.relaxedCss) {
    // Browser mode accepts the units real pages ship. Percentages are sized
    // against the viewport; `auto` becomes zero so flow can continue.
    if (text === 'auto') return 0;
    const percent = text.match(/^(-?[\d.]+)%$/);
    if (percent) {
      const base = Number(context.viewport?.width) > 0
        ? Number(context.viewport.width)
        : rootFontSize * 60;
      return Number(percent[1]) * base / 100;
    }
  }
  failAtElement(`length "${raw}" must be an absolute px/em/rem value`, element);
  return 0;
}

/**
 * Parse a color for use as a paint value. `currentcolor` falls back to the
 * inherited color `parent`.
 * @param {string|undefined} raw
 * @param {{r:number,g:number,b:number,a:number}} currentColor
 * @param {any} [element]
 * @param {{r:number,g:number,b:number,a:number}} [fallback] used when absent
 */
export function parsePaintColor(raw, currentColor, element = null, fallback = null) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const text = String(raw).trim();
  if (text.toLowerCase() === 'currentcolor') return currentColor;
  if (text.toLowerCase() === 'inherit') return currentColor;
  try {
    return parseColor(text, { currentColor });
  } catch (error) {
    if (element) failAtElement(`color "${raw}" is not a valid value`, element);
    throw error;
  }
}

/**
 * Typed render style for one element. `parent` is the typed style of the
 * nearest styled ancestor. UA defaults apply where no declaration exists.
 * @param {any} element
 * @param {object|null} parent typed parent style (see resolveTree)
 * @param {StyleResolver} resolver
 * @param {{viewport: {width:number, height:number}, rootFontSize?:number}} context
 */
export function typedStyle(element, parent, resolver, context) {
  const computed = resolver.compute(element);

  /**
   * Value the element itself declares, or undefined when it falls back to a
   * UA default / inherited value. `hasDeclaration` is what separates an
   * author rule from `INITIAL_VALUES`.
   * @param {string} name
   * @returns {string|undefined}
   */
  const declared = (name) => computed.hasDeclaration(name)
    ? computed.getPropertyValue(name) : undefined;

  const relaxed = Boolean(context && context.relaxedCss);
  let display = declared('display') ?? displayOf(element);
  if (display !== 'block' && display !== 'inline' && display !== 'none') {
    if (!relaxed) {
      failAtElement(`display "${display}" is not supported by the mini flow engine`,
        element);
    }
    // Real pages use flex/grid/table layout. Browser mode degrades them to
    // blocks instead of failing navigation; the strict SVG/document path is
    // unchanged.
    display = 'block';
  }
  if (!relaxed) rejectUnsupported(declared, element);

  const parentFontSize = parent?.fontSize ?? 16;
  const fontTag = UA_FONT_SIZES.get(element.localName);
  const fontSize = declared('font-size') !== undefined
    ? resolveFontSize(declared('font-size'), parentFontSize, context, element)
    : (fontTag ?? parentFontSize);

  const parentColor = parent?.color ?? { r: 0, g: 0, b: 0, a: 1 };
  const currentColor = declared('color') !== undefined
    ? parsePaintColor(declared('color'), parentColor, element, parentColor)
    : parentColor;

  const border = resolveBorder(element, declared, fontSize, context, currentColor);

  /** @param {string} property @param {number} fallback */
  const px = (property, fallback) => parseLength(
    declared(property) ?? fallback, fontSize, context, element);
  /** @param {string} property @param {number[]} emFallback @returns {number} */
  const sidePadding = (property, emFallback) => {
    if (declared(property) !== undefined) return px(property, 0);
    return emFallback * fontSize;
  };
  /** @param {string} property @param {number} index @param {number} emDefault */
  const sideMargin = (property, index, emDefault) => declared(property) !== undefined
    ? px(property, 0)
    : emDefault * fontSize;

  const margins = UA_MARGINS.get(element.localName) ?? [0, 0, 0, 0];
  const paddings = UA_PADDING.get(element.localName) ?? [0, 0, 0, 0];

  return {
    element,
    display,
    fontSize,
    fontFamily: declared('font-family') ?? parent?.fontFamily ?? 'sans-serif',
    fontWeight: declared('font-weight') ??
      UA_FONT_WEIGHTS.get(element.localName) ??
      String(parent?.fontWeight ?? '400'),
    fontStyle: declared('font-style') ??
      UA_FONT_STYLES.get(element.localName) ??
      parent?.fontStyle ?? 'normal',
    letterSpacing: declared('letter-spacing') !== undefined
      ? px('letter-spacing', 0)
      : (parent?.letterSpacing ?? 0),
    color: currentColor,
    colorDeclared: declared('color') !== undefined,
    whiteSpace: declared('white-space') ?? parent?.whiteSpace ?? 'normal',
    textAlign: declared('text-align') ?? parent?.textAlign ?? 'start',
    visibility: declared('visibility') ?? parent?.visibility ?? 'visible',
    opacity: declared('opacity') !== undefined
      ? parseOpacityValue(declared('opacity'), element)
      : 1,
    background: parsePaintColor(declared('background-color'), currentColor,
      element, null),
    height: declared('height') !== undefined && declared('height') !== 'auto'
      ? px('height', 0)
      : null,
    width: declared('width') !== undefined && declared('width') !== 'auto'
      ? px('width', 0)
      : null,
    lineHeight: declared('line-height') !== undefined &&
      declared('line-height') !== 'normal'
      ? resolveLineHeight(declared('line-height'), fontSize, context, element)
      : null,
    margin: [
      sideMargin('margin-top', 0, margins[0]),
      sideMargin('margin-right', 1, margins[1]),
      sideMargin('margin-bottom', 2, margins[2]),
      sideMargin('margin-left', 3, margins[3]),
    ],
    padding: [
      sidePadding('padding-top', paddings[0]),
      sidePadding('padding-right', paddings[1]),
      sidePadding('padding-bottom', paddings[2]),
      sidePadding('padding-left', paddings[3]),
    ],
    borderWidth: border.widths,
    borderStyle: border.style,
    borderColor: border.color,
    borderDeclared: border.declared,
  };
}

const SIDES = ['top', 'right', 'bottom', 'left'];

/**
 * Border widths/styles from the cascade, with the tag's UA frame as default.
 * Shorthand `border: <w> <style> <color>` is classified token-wise because
 * `lib/css` only expands the `border-{width,style,color}` shorthands.
 * Per CSS, a declared width with `border-style: none` paints nothing.
 * @param {any} element
 * @param {(name:string) => string|undefined} declared
 * @param {number} fontSize
 * @param {object} context
 * @param {{r:number,g:number,b:number,a:number}} currentColor
 */
function resolveBorder(element, declared, fontSize, context, currentColor) {
  const ua = UA_BORDERS.get(element.localName) ?? null;
  const shorthand = declared('border');

  let shWidth;
  let shStyle;
  let shColor;
  for (const part of String(shorthand ?? '').trim().split(/\s+/)) {
    if (part === '') continue;
    if (shWidth === undefined && isLengthToken(part)) shWidth = part;
    else if (shStyle === undefined && isStyleToken(part)) shStyle = part;
    else if (shColor === undefined) shColor = part;
  }

  const widthRaw = SIDES.map((side) => declared(`border-${side}-width`) ??
    (shorthand !== undefined ? (shWidth ?? '3px') : undefined));
  const styleRaw = SIDES.map((side) => declared(`border-${side}-style`) ??
    (shStyle ?? (shorthand !== undefined ? 'solid' : undefined)));
  const colorRaw = SIDES.map((side) => declared(`border-${side}-color`) ??
    shColor);

  const declaredAny = widthRaw.some((value) => value !== undefined) ||
    styleRaw.some((value) => value !== undefined) ||
    colorRaw.some((value) => value !== undefined);

  if (!declaredAny) {
    return {
      widths: ua ? [ua.width, ua.width, ua.width, ua.width] : [0, 0, 0, 0],
      style: ua ? ua.style : 'none',
      color: ua ? parseColor(ua.color) : currentColor,
      declared: false,
    };
  }

  const style = styleRaw[0] ?? (ua ? ua.style : 'none');
  const widths = widthRaw.map((value) => {
    if (value === undefined) return style === 'none' ? 0 : KEYWORD_WIDTHS.medium;
    return parseLength(KEYWORD_WIDTHS[value] !== undefined
      ? KEYWORD_WIDTHS[value] : value, fontSize, context, element);
  });
  return {
    widths,
    style,
    color: parsePaintColor(colorRaw[0], currentColor, element, currentColor),
    declared: true,
  };
}

/** CSS border-width keywords in px. */
const KEYWORD_WIDTHS = { thin: 1, medium: 3, thick: 5 };

/** @param {string} value */
function isLengthToken(value) {
  return /^(0|[\d.]+(?:px|em|rem|pt|pc|in|cm|mm|q)|thin|medium|thick)$/i.test(String(value ?? ''));
}

/** @param {string} value */
function isStyleToken(value) {
  return ['solid', 'dashed', 'dotted', 'double', 'groove', 'ridge', 'inset',
    'outset', 'none', 'hidden'].includes(String(value ?? '').toLowerCase());
}

/**
 * `font-size` with keyword and relative scales. Percent scales the parent
 * font size; em/rem resolve through `context`.
 * @param {string} raw @param {number} parentFontSize @param {object} context @param {any} [element]
 */
export function resolveFontSize(raw, parentFontSize, context, element = null) {
  const text = String(raw).trim();
  if (text.toLowerCase() === 'inherit') return parentFontSize;
  if (text.endsWith('%')) return Number(text.slice(0, -1)) / 100 * parentFontSize;
  const units = text.replace(/^[\d.]+/, '');
  if (units === '' || /^[a-z]+$/i.test(units)) {
    const values = text.replace(/[a-z]+$/i, '');
    switch (units.toLowerCase()) {
      case '': case 'px': return Number(values);
      case 'em': return Number(values) * parentFontSize;
      case 'rem': return Number(values) * (context.rootFontSize ?? parentFontSize);
      case 'pt': return Number(values) * 96 / 72;
      case 'larger': return parentFontSize * 1.2;
      case 'smaller': return parentFontSize / 1.2;
      case 'xx-small': return parentFontSize * 0.6;
      case 'x-small': return parentFontSize * 0.75;
      case 'small': return parentFontSize * 0.89;
      case 'medium': return parentFontSize;
      case 'large': return parentFontSize * 1.2;
      case 'x-large': return parentFontSize * 1.5;
      case 'xx-large': return parentFontSize * 2;
      default:
        failAtElement(`font-size "${raw}" is not supported`, element);
        return parentFontSize;
    }
  }
  return parseLength(text, parentFontSize, context, element);
}

/**
 * `line-height` handling: plain numbers are multipliers.
 * @param {string} raw @param {number} fontSize @param {object} context @param {any} [element]
 */
export function resolveLineHeight(raw, fontSize, context, element = null) {
  const text = String(raw).trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text) * fontSize;
  return parseLength(text, fontSize, context, element);
}

/** @param {string} raw @param {any} element */
export function parseOpacityValue(raw, element) {
  const text = String(raw).trim();
  if (text.endsWith('%')) return clamp01(Number(text.slice(0, -1)) / 100);
  const value = Number(text);
  if (!Number.isFinite(value)) {
    failAtElement(`opacity "${raw}" is not a number`, element);
  }
  return clamp01(value);
}

/** @param {[number,number,number,number]|number} sides @param {number} i */
export function side(sides, i) {
  return Array.isArray(sides) ? sides[i] : sides;
}

/**
 * Layout-affecting declarations the mini engine refuses to approximate.
 * @param {(name:string) => string|undefined} declared
 * @param {any} element
 */
function rejectUnsupported(declared, element) {
  for (const property of ['float', 'position']) {
    const value = declared(property);
    if (value !== undefined && value !== '' && value !== 'none' && value !== 'static') {
      failAtElement(`${property}: ${value} is not supported by the mini flow engine`,
        element);
    }
  }
}
