/**
 * Numeric, length and opacity parsing for SVG values.
 *
 * SVG geometry accepts unitless user units plus CSS absolute units; percentage
 * lengths resolve against the current viewport (or the normalized diagonal for
 * stroke widths, as SVG 1.1 specifies). Unknown units and non-finite values are
 * rejected instead of being treated as zero.
 */

import { SvgError } from '../errors.js';

const NUMBER = '[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?';
const NUMBER_RE = new RegExp(`^${NUMBER}$`);
const LENGTH_RE = new RegExp(`^(${NUMBER})([A-Za-z%]*)$`);

/**
 * @param {string|number} value
 * @param {string} [what]
 * @returns {number}
 */
export function parseNumber(value, what = 'number') {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new SvgError(`invalid ${what}: ${value}`);
    return value;
  }
  const text = String(value).trim();
  if (!NUMBER_RE.test(text)) throw new SvgError(`invalid ${what}: "${value}"`);
  const number = Number(text);
  if (!Number.isFinite(number)) throw new SvgError(`invalid ${what}: "${value}"`);
  return number;
}

/**
 * Parse a whitespace/comma separated number list.
 * @param {string|number|Array<string|number>} value
 * @param {string} [what]
 * @returns {number[]}
 */
export function parseNumberList(value, what = 'number list') {
  if (Array.isArray(value)) return value.map((item) => parseNumber(item, what));
  if (typeof value === 'number') return [parseNumber(value, what)];
  const text = String(value).trim();
  if (text === '') return [];
  const parts = text.split(/(?:\s*,\s*|\s+)/).filter((part) => part !== '');
  return parts.map((part) => parseNumber(part, what));
}

/**
 * @typedef {object} LengthContext
 * @property {number} [fontSize] used by `em`, `ex` and `rem`
 * @property {{width:number, height:number}} [viewport] used by percentages
 * @property {'x'|'y'|'diagonal'|'other'} [axis]
 * @property {number} [rootFontSize]
 */

/**
 * Parse one SVG length into user units (pixels for a browser-like surface).
 *
 * @param {string|number} value
 * @param {LengthContext} [context]
 * @param {string} [what]
 * @returns {number}
 */
export function parseLength(value, context = {}, what = 'length') {
  if (typeof value === 'number') return parseNumber(value, what);
  const text = String(value).trim();
  if (text === '') throw new SvgError(`empty ${what}`);
  const match = LENGTH_RE.exec(text);
  if (!match) throw new SvgError(`invalid ${what}: "${value}"`);
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const fontSize = context.fontSize ?? 16;
  if (unit === '' || unit === 'px') return amount;
  if (unit === '%') {
    if (!context.viewport) throw new SvgError(`percentage ${what} needs a viewport`);
    const { width, height } = context.viewport;
    const axis = context.axis ?? 'x';
    if (axis === 'x') return (amount / 100) * width;
    if (axis === 'y') return (amount / 100) * height;
    return (amount / 100) * Math.sqrt((width * width + height * height) / 2);
  }
  if (unit === 'pt') return amount * 96 / 72;
  if (unit === 'pc') return amount * 16;
  if (unit === 'in') return amount * 96;
  if (unit === 'cm') return amount * 96 / 2.54;
  if (unit === 'mm') return amount * 96 / 25.4;
  if (unit === 'q') return amount * 96 / 101.6;
  if (unit === 'em') return amount * fontSize;
  if (unit === 'ex') return amount * fontSize / 2;
  if (unit === 'rem') return amount * (context.rootFontSize ?? 16);
  throw new SvgError(`unknown unit "${match[2]}" in ${what} "${value}"`);
}

/**
 * Parse an opacity value (number or percentage), clamped to `[0, 1]`.
 * @param {string|number} value
 * @returns {number}
 */
export function parseOpacity(value) {
  if (typeof value === 'string' && value.trim().endsWith('%')) {
    const n = parseNumber(value.trim().slice(0, -1), 'opacity');
    return clamp01(n / 100);
  }
  return clamp01(parseNumber(value, 'opacity'));
}

/** @param {number} value */
export function clamp01(value) {
  return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

/**
 * Parse a positive-or-zero length; negative geometry is invalid in most SVG
 * attributes (rect width/height, radii).
 * @param {string|number} value
 * @param {LengthContext} context
 * @param {string} what
 */
export function parseNonNegativeLength(value, context, what) {
  const n = parseLength(value, context, what);
  if (n < 0) throw new SvgError(`negative ${what}: "${value}"`);
  return n;
}
