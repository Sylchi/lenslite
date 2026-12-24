/**
 * SVG/CSS color and paint parsing.
 *
 * Colors are returned as straight-alpha `{r, g, b, a}` with 8-bit channels and
 * an alpha in `[0, 1]`. Supported syntaxes are hex (`#rgb`, `#rgba`, `#rrggbb`,
 * `#rrggbbaa`), legacy and modern `rgb()`/`rgba()`, `hsl()`/`hsla()` with CSS
 * angle units, the CSS named colors and `transparent`.
 *
 * Paint values additionally recognise `none`, `currentColor` and `url(#id)`
 * references. Paint servers (gradients, patterns) are represented as a
 * reference and rejected by the raster renderer with the element location; SVG
 * text and icons do not need them.
 */

import { SvgError } from '../errors.js';
import { clamp01, parseNumber } from './numbers.js';

/** @typedef {{r:number, g:number, b:number, a:number}} Color */
/** @typedef {{type:'none'} | {type:'color', color:Color} |
 *            {type:'url', id:string, fallback:(object|null)}} Paint */

/** CSS Color Level 4 named colors, as `rrggbb`. */
const NAMED_HEX = {
  aliceblue: 'f0f8ff', antiquewhite: 'faebd7', aqua: '00ffff', aquamarine: '7fffd4',
  azure: 'f0ffff', beige: 'f5f5dc', bisque: 'ffe4c4', black: '000000',
  blanchedalmond: 'ffebcd', blue: '0000ff', blueviolet: '8a2be2', brown: 'a52a2a',
  burlywood: 'deb887', cadetblue: '5f9ea0', chartreuse: '7fff00', chocolate: 'd2691e',
  coral: 'ff7f50', cornflowerblue: '6495ed', cornsilk: 'fff8dc', crimson: 'dc143c',
  cyan: '00ffff', darkblue: '00008b', darkcyan: '008b8b', darkgoldenrod: 'b8860b',
  darkgray: 'a9a9a9', darkgreen: '006400', darkgrey: 'a9a9a9', darkkhaki: 'bdb76b',
  darkmagenta: '8b008b', darkolivegreen: '556b2f', darkorange: 'ff8c00',
  darkorchid: '9932cc', darkred: '8b0000', darksalmon: 'e9967a',
  darkseagreen: '8fbc8f', darkslateblue: '483d8b', darkslategray: '2f4f4f',
  darkslategrey: '2f4f4f', darkturquoise: '00ced1', darkviolet: '9400d3',
  deeppink: 'ff1493', deepskyblue: '00bfff', dimgray: '696969', dimgrey: '696969',
  dodgerblue: '1e90ff', firebrick: 'b22222', floralwhite: 'fffaf0',
  forestgreen: '228b22', fuchsia: 'ff00ff', gainsboro: 'dcdcdc',
  ghostwhite: 'f8f8ff', gold: 'ffd700', goldenrod: 'daa520', gray: '808080',
  green: '008000', greenyellow: 'adff2f', grey: '808080', honeydew: 'f0fff0',
  hotpink: 'ff69b4', indianred: 'cd5c5c', indigo: '4b0082', ivory: 'fffff0',
  khaki: 'f0e68c', lavender: 'e6e6fa', lavenderblush: 'fff0f5', lawngreen: '7cfc00',
  lemonchiffon: 'fffacd', lightblue: 'add8e6', lightcoral: 'f08080',
  lightcyan: 'e0ffff', lightgoldenrodyellow: 'fafad2', lightgray: 'd3d3d3',
  lightgreen: '90ee90', lightgrey: 'd3d3d3', lightpink: 'ffb6c1',
  lightsalmon: 'ffa07a', lightseagreen: '20b2aa', lightskyblue: '87cefa',
  lightslategray: '778899', lightslategrey: '778899', lightsteelblue: 'b0c4de',
  lightyellow: 'ffffe0', lime: '00ff00', limegreen: '32cd32', linen: 'faf0e6',
  magenta: 'ff00ff', maroon: '800000', mediumaquamarine: '66cdaa',
  mediumblue: '0000cd', mediumorchid: 'ba55d3', mediumpurple: '9370db',
  mediumseagreen: '3cb371', mediumslateblue: '7b68ee', mediumspringgreen: '00fa9a',
  mediumturquoise: '48d1cc', mediumvioletred: 'c71585', midnightblue: '191970',
  mintcream: 'f5fffa', mistyrose: 'ffe4e1', moccasin: 'ffe4b5',
  navajowhite: 'ffdead', navy: '000080', oldlace: 'fdf5e6', olive: '808000',
  olivedrab: '6b8e23', orange: 'ffa500', orangered: 'ff4500', orchid: 'da70d6',
  palegoldenrod: 'eee8aa', palegreen: '98fb98', paleturquoise: 'afeeee',
  palevioletred: 'db7093', papayawhip: 'ffefd5', peachpuff: 'ffdab9', peru: 'cd853f',
  pink: 'ffc0cb', plum: 'dda0dd', powderblue: 'b0e0e6', purple: '800080',
  rebeccapurple: '663399', red: 'ff0000', rosybrown: 'bc8f8f', royalblue: '4169e1',
  saddlebrown: '8b4513', salmon: 'fa8072', sandybrown: 'f4a460', seagreen: '2e8b57',
  seashell: 'fff5ee', sienna: 'a0522d', silver: 'c0c0c0', skyblue: '87ceeb',
  slateblue: '6a5acd', slategray: '708090', slategrey: '708090', snow: 'fffafa',
  springgreen: '00ff7f', steelblue: '4682b4', tan: 'd2b48c', teal: '008080',
  thistle: 'd8bfd8', tomato: 'ff6347', turquoise: '40e0d0', violet: 'ee82ee',
  wheat: 'f5deb3', white: 'ffffff', whitesmoke: 'f5f5f5', yellow: 'ffff00',
  yellowgreen: '9acd32',
};

/** @type {Record<string, Color>} */
export const NAMED_COLORS = Object.freeze(Object.fromEntries(
  Object.entries(NAMED_HEX).map(([name, hex]) => [name, Object.freeze({
    r: parseInt(hex.slice(0, 2), 16),
    g: parseInt(hex.slice(2, 4), 16),
    b: parseInt(hex.slice(4, 6), 16),
    a: 1,
  })]),
));

export const BLACK = Object.freeze({ r: 0, g: 0, b: 0, a: 1 });
export const WHITE = Object.freeze({ r: 255, g: 255, b: 255, a: 1 });
export const TRANSPARENT = Object.freeze({ r: 0, g: 0, b: 0, a: 0 });

/**
 * @param {string} input
 * @param {{currentColor?:Color}} [options]
 * @returns {Color}
 */
export function parseColor(input, options = {}) {
  const text = String(input).trim();
  if (text === '') throw new SvgError('empty color');
  const lower = text.toLowerCase();
  if (lower === 'transparent') return { ...TRANSPARENT };
  if (lower === 'currentcolor') {
    const color = options.currentColor ?? BLACK;
    return { r: color.r, g: color.g, b: color.b, a: color.a };
  }
  if (lower[0] === '#') return parseHex(text);
  if (lower.startsWith('rgb(') || lower.startsWith('rgba(')) return parseRgbFunction(text);
  if (lower.startsWith('hsl(') || lower.startsWith('hsla(')) return parseHslFunction(text);
  if (Object.prototype.hasOwnProperty.call(NAMED_COLORS, lower)) {
    return { ...NAMED_COLORS[lower] };
  }
  throw new SvgError(`unknown color "${input}"`);
}

/** @param {string} text */
function parseHex(text) {
  const digits = text.slice(1);
  if (!/^[0-9a-fA-F]+$/.test(digits)) throw new SvgError(`invalid hex color "${text}"`);
  let r;
  let g;
  let b;
  let a = 1;
  if (digits.length === 3 || digits.length === 4) {
    r = parseInt(digits[0] + digits[0], 16);
    g = parseInt(digits[1] + digits[1], 16);
    b = parseInt(digits[2] + digits[2], 16);
    if (digits.length === 4) a = parseInt(digits[3] + digits[3], 16) / 255;
  } else if (digits.length === 6 || digits.length === 8) {
    r = parseInt(digits.slice(0, 2), 16);
    g = parseInt(digits.slice(2, 4), 16);
    b = parseInt(digits.slice(4, 6), 16);
    if (digits.length === 8) a = parseInt(digits.slice(6, 8), 16) / 255;
  } else {
    throw new SvgError(`hex color "${text}" must have 3, 4, 6 or 8 digits`);
  }
  return { r, g, b, a };
}

/** @param {string} text */
function functionBody(text) {
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open < 0 || close < open) throw new SvgError(`invalid color function "${text}"`);
  if (text.slice(close + 1).trim() !== '') {
    throw new SvgError(`unexpected text after color function "${text}"`);
  }
  return text.slice(open + 1, close);
}

/**
 * Split `rgb()` channels from either comma syntax or CSS Color 4 space syntax.
 * @param {string} body
 * @returns {[string[], string|undefined]}
 */
function splitChannels(body) {
  const slash = body.split('/');
  if (slash.length > 2) throw new SvgError(`invalid alpha in "${body}"`);
  const channels = slash[0].includes(',')
    ? slash[0].split(',').map((part) => part.trim())
    : slash[0].trim().split(/\s+/).filter(Boolean);
  return [channels, slash[1] === undefined ? undefined : slash[1].trim()];
}

/** @param {string} token */
function channelValue(token) {
  if (token === undefined) throw new SvgError('missing color channel');
  if (token.endsWith('%')) {
    return clampByte(parseNumber(token.slice(0, -1), 'color channel') * 255 / 100);
  }
  return clampByte(parseNumber(token, 'color channel'));
}

/** @param {string|undefined} token @returns {number} */
function alphaValue(token) {
  if (token === undefined) return 1;
  if (token.endsWith('%')) return clamp01(parseNumber(token.slice(0, -1), 'alpha') / 100);
  return clamp01(parseNumber(token, 'alpha'));
}

/** @param {string} text */
function parseRgbFunction(text) {
  const [channels, alpha] = splitChannels(functionBody(text));
  let color;
  if (channels.length === 3) {
    color = {
      r: channelValue(channels[0]),
      g: channelValue(channels[1]),
      b: channelValue(channels[2]),
      a: alphaValue(alpha),
    };
  } else if (alpha === undefined && channels.length === 4) {
    // legacy comma syntax: rgba(r, g, b, a)
    color = {
      r: channelValue(channels[0]),
      g: channelValue(channels[1]),
      b: channelValue(channels[2]),
      a: alphaValue(channels[3]),
    };
  } else {
    throw new SvgError(`${lowerPrefix(text)}() needs 3 channels in "${text}"`);
  }
  return {
    r: color.r,
    g: color.g,
    b: color.b,
    a: color.a,
  };
}

/** @param {string} text */
function parseHslFunction(text) {
  const [channels, alpha] = splitChannels(functionBody(text));
  let hue;
  let saturation;
  let lightness;
  let outAlpha;
  if (channels.length === 3) {
    [hue, saturation, lightness] = channels;
    outAlpha = alphaValue(alpha);
  } else if (alpha === undefined && channels.length === 4) {
    // legacy comma syntax: hsla(h, s%, l%, a)
    [hue, saturation, lightness] = channels;
    outAlpha = alphaValue(channels[3]);
  } else {
    throw new SvgError(`${lowerPrefix(text)}() needs 3 channels in "${text}"`);
  }
  const [r, g, b] = hslToRgb(angleDegrees(hue), percentage(saturation, 'saturation'),
    percentage(lightness, 'lightness'));
  return { r, g, b, a: outAlpha };
}

/** First word of a color function used in error messages. */
function lowerPrefix(text) {
  const open = text.indexOf('(');
  return text.slice(0, open >= 0 ? open : text.length).toLowerCase() || 'rgb';
}

/** @param {string} token */
function angleDegrees(token) {
  const lower = token.toLowerCase();
  if (lower.endsWith('deg')) return parseNumber(lower.slice(0, -3), 'hue');
  if (lower.endsWith('grad')) return parseNumber(lower.slice(0, -4), 'hue') * 0.9;
  if (lower.endsWith('turn')) return parseNumber(lower.slice(0, -4), 'hue') * 360;
  if (lower.endsWith('rad')) return parseNumber(lower.slice(0, -3), 'hue') * 180 / Math.PI;
  return parseNumber(lower, 'hue');
}

/** @param {string} token @param {string} what */
function percentage(token, what) {
  if (!token.endsWith('%')) throw new SvgError(`hsl() ${what} must be a percentage`);
  return clamp01(parseNumber(token.slice(0, -1), what) / 100);
}

/**
 * @param {number} hue degrees
 * @param {number} saturation 0..1
 * @param {number} lightness 0..1
 * @returns {[number, number, number]}
 */
function hslToRgb(hue, saturation, lightness) {
  const h = ((hue % 360) + 360) % 360 / 360;
  if (saturation === 0) {
    const v = clampByte(lightness * 255);
    return [v, v, v];
  }
  const q = lightness < 0.5
    ? lightness * (1 + saturation)
    : lightness + saturation - lightness * saturation;
  const p = 2 * lightness - q;
  return [
    clampByte(hueChannel(p, q, h + 1 / 3) * 255),
    clampByte(hueChannel(p, q, h) * 255),
    clampByte(hueChannel(p, q, h - 1 / 3) * 255),
  ];
}

/** @param {number} p @param {number} q @param {number} t */
function hueChannel(p, q, t) {
  let value = t;
  if (value < 0) value += 1;
  if (value > 1) value -= 1;
  if (value < 1 / 6) return p + (q - p) * 6 * value;
  if (value < 1 / 2) return q;
  if (value < 2 / 3) return p + (q - p) * (2 / 3 - value) * 6;
  return p;
}

/** @param {number} value */
function clampByte(value) {
  const rounded = Math.round(value);
  return rounded <= 0 ? 0 : rounded >= 255 ? 255 : rounded;
}

/**
 * Parse a paint value.
 *
 * @param {string} input
 * @param {{currentColor?:Color}} [options]
 * @returns {Paint}
 */
export function parsePaint(input, options = {}) {
  const text = String(input).trim();
  if (text === 'none') return { type: 'none' };
  const lower = text.toLowerCase();
  if (lower.startsWith('url(')) {
    const match = /^url\(\s*(?:'([^']*)'|"([^"]*)"|([^)'"]*))\s*\)\s*(.*)$/.exec(text);
    if (!match) throw new SvgError(`invalid paint reference "${input}"`);
    const target = match[1] ?? match[2] ?? match[3] ?? '';
    if (!target.startsWith('#')) {
      throw new SvgError(`paint reference "${input}" must use a fragment id`);
    }
    const fallbackText = match[4]?.trim() ?? '';
    return {
      type: 'url',
      id: target.slice(1),
      fallback: fallbackText === '' ? null : parsePaint(fallbackText, options),
    };
  }
  if (lower === 'context-fill' || lower === 'context-stroke') {
    throw new SvgError(`paint value "${input}" is not supported`);
  }
  return { type: 'color', color: parseColor(text, options) };
}

/**
 * @param {Color} color
 * @returns {string}
 */
export function formatColor(color) {
  const hex = (value) => value.toString(16).padStart(2, '0');
  return color.a >= 1
    ? `#${hex(color.r)}${hex(color.g)}${hex(color.b)}`
    : `rgba(${color.r}, ${color.g}, ${color.b}, ${Number(color.a.toFixed(3))})`;
}
