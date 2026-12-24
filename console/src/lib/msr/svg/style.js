/**
 * SVG paint/style resolution.
 *
 * SVG styling has three layers, in increasing priority: presentation
 * attributes, CSS rules (including inline `<style>` sheets), and the `style`
 * attribute. This module implements that cascade with the existing CSS parser
 * and selector engine, then resolves the handful of properties the rasterizer
 * understands into typed values (paints, lengths in user units, enums).
 *
 * Properties follow SVG's inheritance rules; `inherit`, `initial` and `unset`
 * are honoured. Unknown CSS properties are ignored (as CSS requires), but a
 * known property with an invalid value throws with the element location.
 */

import { SvgError } from '../errors.js';
import { BLACK, parseColor, parsePaint } from './color.js';
import {
  clamp01,
  parseLength,
  parseNumber,
  parseNumberList,
  parseOpacity,
} from './numbers.js';
import { parseStylesheet, parseDeclarations, specificity } from '../css/index.js';
import { matchesSelector } from '../html/selectors.js';

/** @typedef {import('./color.js').Paint} Paint */

const INHERITED = new Set([
  'fill', 'fill-opacity', 'fill-rule',
  'stroke', 'stroke-opacity', 'stroke-width', 'stroke-linecap',
  'stroke-linejoin', 'stroke-miterlimit', 'stroke-dasharray', 'stroke-dashoffset',
  'color', 'visibility',
  'font-family', 'font-size', 'font-weight', 'font-style',
  'text-anchor', 'letter-spacing', 'xml-space', 'shape-rendering',
]);

const PRESENTATION_ATTRIBUTES = new Set([
  'fill', 'fill-opacity', 'fill-rule',
  'stroke', 'stroke-opacity', 'stroke-width', 'stroke-linecap',
  'stroke-linejoin', 'stroke-miterlimit', 'stroke-dasharray', 'stroke-dashoffset',
  'opacity', 'color', 'display', 'visibility',
  'font-family', 'font-size', 'font-weight', 'font-style',
  'text-anchor', 'letter-spacing',
  'clip-path', 'mask', 'filter', 'vector-effect', 'shape-rendering',
]);

/**
 * CSS property name -> computed-style key. `base()` walks the inherited/initial
 * chain with these keys because parent styles use camelCase fields.
 */
const PROPERTY_KEYS = Object.freeze({
  'fill': 'fill', 'fill-opacity': 'fillOpacity', 'fill-rule': 'fillRule',
  'stroke': 'stroke', 'stroke-opacity': 'strokeOpacity',
  'stroke-width': 'strokeWidth', 'stroke-linecap': 'strokeLinecap',
  'stroke-linejoin': 'strokeLinejoin', 'stroke-miterlimit': 'strokeMiterlimit',
  'stroke-dasharray': 'strokeDasharray', 'stroke-dashoffset': 'strokeDashoffset',
  'opacity': 'opacity', 'color': 'color', 'display': 'display',
  'visibility': 'visibility', 'font-family': 'fontFamily',
  'font-size': 'fontSize', 'font-weight': 'fontWeight',
  'font-style': 'fontStyle', 'text-anchor': 'textAnchor',
  'letter-spacing': 'letterSpacing', 'clip-path': 'clipPath', 'mask': 'mask',
  'filter': 'filter', 'vector-effect': 'vectorEffect',
  'shape-rendering': 'shapeRendering',
});

const INITIAL = Object.freeze({
  fill: Object.freeze({ type: 'color', color: BLACK }),
  fillOpacity: 1,
  fillRule: 'nonzero',
  stroke: Object.freeze({ type: 'none' }),
  strokeOpacity: 1,
  strokeWidth: 1,
  strokeLinecap: 'butt',
  strokeLinejoin: 'miter',
  strokeMiterlimit: 4,
  strokeDasharray: null,
  strokeDashoffset: 0,
  opacity: 1,
  color: BLACK,
  display: 'inline',
  visibility: 'visible',
  fontFamily: 'sans-serif',
  fontSize: 16,
  fontWeight: 400,
  fontStyle: 'normal',
  textAnchor: 'start',
  letterSpacing: 0,
  xmlSpace: 'default',
  clipPath: null,
  mask: null,
  filter: null,
  vectorEffect: 'none',
  shapeRendering: 'auto',
});

/**
 * A fresh style object with the SVG initial values.
 * @param {{currentColor?:import('./color.js').Color}} [options]
 */
export function initialStyle(options = {}) {
  const color = options.currentColor ?? BLACK;
  return {
    ...INITIAL,
    color,
    fill: { type: 'color', color: { r: color.r, g: color.g, b: color.b, a: color.a } },
  };
}

/**
 * Precompute CSS rules from every `<style>` element in the document.
 *
 * @param {import('./parse.js').SvgDocument} document
 * @returns {Array<{selector:string, property:string, value:string, important:boolean,
 *                  specificity:number[], order:number}>}
 */
export function prepareStyleSheets(document) {
  /** @type {Array<{selector:string, property:string, value:string, important:boolean,
   *                specificity:number[], order:number}>} */
  const out = [];
  let order = 0;
  const visit = (element) => {
    if (element.localName === 'style') {
      const type = element.getAttribute('type');
      if (type !== null && type.trim() !== '' && !/^text\/css$/i.test(type.trim())) return;
      try {
        const sheet = parseStylesheet(element.textContent);
        for (const rule of sheet.rules) {
          for (const selector of rule.selectors) {
            const score = specificity(selector);
            for (const declaration of rule.declarations) {
              out.push({
                selector,
                property: declaration.property,
                value: declaration.value,
                important: declaration.important,
                specificity: score,
                order: order++,
              });
            }
          }
        }
      } catch (error) {
        throw new SvgError(`invalid SVG stylesheet: ${error.message}`, {
          offset: element.offset, line: element.line, column: element.column, element,
        });
      }
      return;
    }
    for (const child of element.children) visit(child);
  };
  if (document.documentElement) visit(document.documentElement);
  return out;
}

/**
 * Resolve the computed style for one element.
 *
 * @param {import('./parse.js').SvgElement} element
 * @param {ReturnType<typeof initialStyle>} parentStyle
 * @param {{styleRules?:Array<object>, viewport?:{width:number, height:number},
 *          rootFontSize?:number, currentColor?:import('./color.js').Color}} [context]
 */
export function styleFor(element, parentStyle, context = {}) {
  const parent = parentStyle ?? initialStyle(context);
  const matched = matchedDeclarations(element, context.styleRules ?? []);
  const viewport = context.viewport ?? { width: 300, height: 150 };
  const rootFontSize = context.rootFontSize ?? 16;

  const pick = (/** @type {string} */ property) => matched.get(property);
  const base = (/** @type {string} */ property) => {
    const key = PROPERTY_KEYS[property];
    const initial = INITIAL[key];
    const inherited = INHERITED.has(property) ? parent[key] : undefined;
    const candidate = pick(property);
    if (!candidate) return inherited === undefined ? initial : inherited;
    const value = candidate.value.trim();
    const lower = value.toLowerCase();
    if (lower === 'inherit') return inherited === undefined ? initial : inherited;
    if (lower === 'initial') return initial;
    if (lower === 'unset') return inherited === undefined ? initial : inherited;
    return value;
  };

  try {
    const color = resolveColor(base('color'), parent.color ?? BLACK);
    const fontSize = resolveFontSize(base('font-size'), parent.fontSize, viewport, rootFontSize);
    const lengthContext = (/** @type {'x'|'y'|'diagonal'|'other'} */ axis) => ({
      fontSize, viewport, axis, rootFontSize,
    });

    const fill = resolvePaint(base('fill'), color);
    const stroke = resolvePaint(base('stroke'), color);
    const fillOpacity = parseOpacity(base('fill-opacity'));
    const strokeOpacity = parseOpacity(base('stroke-opacity'));
    const strokeWidth = parseLength(base('stroke-width'), lengthContext('diagonal'), 'stroke-width');
    if (strokeWidth < 0) throw new SvgError('stroke-width must not be negative');
    const strokeMiterlimit = parseNumber(base('stroke-miterlimit'), 'stroke-miterlimit');
    if (strokeMiterlimit < 1) throw new SvgError('stroke-miterlimit must be at least 1');
    const fillRule = enumValue(base('fill-rule'), ['nonzero', 'evenodd'], 'fill-rule');
    const linecap = enumValue(base('stroke-linecap'), ['butt', 'round', 'square'],
      'stroke-linecap');
    const linejoin = enumValue(base('stroke-linejoin'), ['miter', 'round', 'bevel'],
      'stroke-linejoin');
    const dasharray = resolveDashArray(base('stroke-dasharray'), lengthContext('diagonal'));
    const dashoffset = parseLength(base('stroke-dashoffset'), lengthContext('diagonal'),
      'stroke-dashoffset');
    const letterSpacing = resolveLetterSpacing(base('letter-spacing'), lengthContext('x'));
    const fontWeight = resolveFontWeight(base('font-weight'), parent.fontWeight);
    const fontStyle = enumValue(base('font-style'), ['normal', 'italic', 'oblique'], 'font-style');
    const textAnchor = enumValue(base('text-anchor'), ['start', 'middle', 'end'], 'text-anchor');
    const visibility = enumValue(base('visibility'), ['visible', 'hidden', 'collapse'], 'visibility');
    const display = String(base('display')).trim().toLowerCase();
    const xmlSpace = resolveXmlSpace(element, parent.xmlSpace);

    return {
      fill,
      fillOpacity,
      fillRule,
      stroke,
      strokeOpacity,
      strokeWidth,
      strokeLinecap: linecap,
      strokeLinejoin: linejoin,
      strokeMiterlimit,
      strokeDasharray: dasharray,
      strokeDashoffset: dashoffset,
      opacity: parseOpacity(base('opacity')),
      color,
      display,
      visibility,
      fontFamily: String(base('font-family')),
      fontSize,
      fontWeight,
      fontStyle,
      textAnchor,
      letterSpacing,
      xmlSpace,
      clipPath: referenceValue(base('clip-path')),
      mask: referenceValue(base('mask')),
      filter: referenceValue(base('filter')),
      vectorEffect: String(base('vector-effect')).trim(),
      shapeRendering: String(base('shape-rendering')),
    };
  } catch (error) {
    if (error instanceof SvgError && error.line !== undefined) throw error;
    throw new SvgError(error.message,
      { offset: element.offset, line: element.line, column: element.column, element });
  }
}

/**
 * @param {import('./parse.js').SvgElement} element
 * @param {Array<object>} rules
 * @returns {Map<string, {value:string, important:boolean, specificity:number[], order:number, inline:boolean}>}
 */
function matchedDeclarations(element, rules) {
  /** @type {Map<string, {value:string, important:boolean, specificity:number[], order:number, inline:boolean}>} */
  const matched = new Map();
  let order = 0;

  const consider = (property, value, important, score, inline) => {
    const candidate = {
      value: String(value), important: Boolean(important), specificity: score, order: order++, inline,
    };
    const previous = matched.get(property);
    if (!previous || better(candidate, previous)) matched.set(property, candidate);
  };

  for (const name of element.getAttributeNames()) {
    if (!PRESENTATION_ATTRIBUTES.has(name)) continue;
    consider(name, element.getAttribute(name), false, [-1, 0, 0], false);
  }

  for (const rule of rules) {
    let matches = false;
    try {
      matches = matchesSelector(element, rule.selector);
    } catch (error) {
      throw new SvgError(`cannot evaluate selector "${rule.selector}": ${error.message}`,
        { offset: element.offset, line: element.line, column: element.column, element });
    }
    if (!matches) continue;
    consider(rule.property, rule.value, rule.important, rule.specificity, false);
  }

  const inline = element.getAttribute('style');
  if (inline !== null && inline.trim() !== '') {
    try {
      for (const declaration of parseDeclarations(inline)) {
        consider(declaration.property, declaration.value, declaration.important,
          [1, 0, 0, 0], true);
      }
    } catch (error) {
      throw new SvgError(`invalid style attribute: ${error.message}`,
        { offset: element.offset, line: element.line, column: element.column, element });
    }
  }
  return matched;
}

function better(candidate, previous) {
  if (candidate.important !== previous.important) return candidate.important;
  if (candidate.inline !== previous.inline) return candidate.inline;
  for (let i = 0; i < 3; i++) {
    const a = candidate.specificity[i] ?? 0;
    const b = previous.specificity[i] ?? 0;
    if (a !== b) return a > b;
  }
  return candidate.order >= previous.order;
}

/** @param {string} value @param {import('./color.js').Color} current */
function resolveColor(value, current) {
  if (value && typeof value === 'object' && typeof value.r === 'number') {
    return { r: value.r, g: value.g, b: value.b, a: value.a ?? 1 };
  }
  const text = String(value).trim();
  if (text.toLowerCase() === 'currentcolor') return current;
  return parseColor(text, { currentColor: current });
}

/** @param {string} value @param {import('./color.js').Color} current @returns {Paint} */
function resolvePaint(value, current) {
  if (value && typeof value === 'object' && typeof value.type === 'string') {
    return value;
  }
  return parsePaint(String(value), { currentColor: current });
}

/**
 * @param {string} value
 * @param {number} parentSize
 * @param {{width:number, height:number}} viewport
 * @param {number} rootFontSize
 */
function resolveFontSize(value, parentSize, viewport, rootFontSize) {
  const text = String(value).trim();
  const lower = text.toLowerCase();
  let size;
  if (lower.endsWith('%')) {
    size = parentSize * parseNumber(text.slice(0, -1), 'font-size') / 100;
  } else if (lower.endsWith('em') && !lower.endsWith('rem')) {
    size = parentSize * parseNumber(text.slice(0, -2), 'font-size');
  } else if (lower.endsWith('rem')) {
    size = rootFontSize * parseNumber(text.slice(0, -3), 'font-size');
  } else {
    size = parseLength(text, { fontSize: parentSize, viewport, rootFontSize }, 'font-size');
  }
  if (!(size > 0)) throw new SvgError(`font-size must be positive, got "${value}"`);
  return size;
}

/** @param {string} value @param {number} parentWeight */
function resolveFontWeight(value, parentWeight) {
  const text = String(value).trim().toLowerCase();
  if (text === 'normal') return 400;
  if (text === 'bold') return 700;
  if (text === 'bolder') return Math.min(900, parentWeight + 300);
  if (text === 'lighter') return Math.max(100, parentWeight - 300);
  const weight = parseNumber(text, 'font-weight');
  if (weight < 1 || weight > 1000) throw new SvgError(`font-weight ${weight} is out of range`);
  return weight;
}

/**
 * @param {string} value
 * @param {Array<string>} allowed
 * @param {string} property
 */
function enumValue(value, allowed, property) {
  const text = String(value).trim().toLowerCase();
  if (!allowed.includes(text)) {
    throw new SvgError(`unsupported ${property} "${value}"`);
  }
  return text;
}

/** @param {string} value @param {object} lengthContext */
function resolveDashArray(value, lengthContext) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (text.toLowerCase() === 'none' || text === '') return null;
  const numbers = Array.isArray(value) ? value : parseNumberList(text, 'stroke-dasharray');
  const lengths = numbers.map((item) => parseLength(item, lengthContext, 'stroke-dasharray'));
  if (lengths.some((length) => length < 0)) {
    throw new SvgError('stroke-dasharray values must not be negative');
  }
  if (lengths.reduce((sum, length) => sum + length, 0) <= 0) return null;
  return lengths;
}

/** @param {string} value @param {object} lengthContext */
function resolveLetterSpacing(value, lengthContext) {
  const text = String(value).trim();
  if (text.toLowerCase() === 'normal') return 0;
  return parseLength(text, lengthContext, 'letter-spacing');
}

/** @param {string} value */
function referenceValue(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text === '' || text.toLowerCase() === 'none' ? null : text;
}

/**
 * @param {import('./parse.js').SvgElement} element
 * @param {string} parentValue
 */
function resolveXmlSpace(element, parentValue) {
  const attribute = element.getAttribute('xml:space');
  const value = (attribute ?? parentValue ?? 'default').trim().toLowerCase();
  if (value !== 'default' && value !== 'preserve') {
    throw new SvgError(`unsupported xml:space "${value}"`);
  }
  return value;
}

export { INHERITED, PRESENTATION_ATTRIBUTES };
