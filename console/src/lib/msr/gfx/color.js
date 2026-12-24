/**
 * Colour space math: sRGB, linear RGB, OKLab/OKLCH, CIE Lab, contrast and
 * perceptual interpolation.
 *
 * Colours are carried as `{r, g, b, a}` with components in `[0, 1]` unless a
 * function name says otherwise. The sRGB values are *encoded* (gamma-compressed)
 * as they appear in a stylesheet; `srgbToLinear` and `linearToSrgb` move
 * between that and light-linear intensity.
 *
 * Why OKLab: interpolating sRGB values directly makes a red-to-green fade pass
 * through a muddy dark yellow, because the midpoint of the numeric cube is not
 * the perceptual midpoint. OKLab is a perceptual space, so the same fade keeps
 * its lightness and chroma. That is the difference between a gradient that
 * looks designed and one that looks accidental.
 */

import { GfxFormatError, GfxRangeError } from '../errors.js';
import { finite, inRange } from './validate.js';

/** @typedef {{r: number, g: number, b: number, a?: number}} Color */
/** @typedef {{L: number, a: number, b: number}} Oklab */
/** @typedef {{L: number, C: number, h: number}} Oklch */

/**
 * Clamp a colour component to `[0, 1]`.
 * @param {number} value
 * @returns {number}
 */
function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/**
 * Normalize a colour object, defaulting alpha to 1.
 * @param {Color} value
 * @param {string} [field]
 * @returns {{r: number, g: number, b: number, a: number}}
 */
export function normalizeColor(value, field = 'color') {
  if (!value || typeof value !== 'object') {
    throw new GfxFormatError(`${field} must be an {r, g, b, a} object`, { field, value });
  }
  return {
    r: inRange(value.r, 0, 1, `${field}.r`),
    g: inRange(value.g, 0, 1, `${field}.g`),
    b: inRange(value.b, 0, 1, `${field}.b`),
    a: inRange(value.a ?? 1, 0, 1, `${field}.a`),
  };
}

/**
 * sRGB transfer function: encoded value to linear light.
 * @param {number} value
 * @returns {number}
 */
export function srgbToLinear(value) {
  const encoded = inRange(value, 0, 1, 'value');
  return encoded <= 0.04045 ? encoded / 12.92 : ((encoded + 0.055) / 1.055) ** 2.4;
}

/**
 * Inverse sRGB transfer function: linear light to encoded value.
 * @param {number} value
 * @returns {number}
 */
export function linearToSrgb(value) {
  const linear = inRange(value, 0, 1, 'value');
  return linear <= 0.0031308 ? linear * 12.92 : 1.055 * linear ** (1 / 2.4) - 0.055;
}

/**
 * Parse `#rgb`, `#rgba`, `#rrggbb` or `#rrggbbaa`.
 * @param {string} hex
 * @returns {{r: number, g: number, b: number, a: number}}
 */
export function hexToRgb(hex) {
  if (typeof hex !== 'string') {
    throw new GfxFormatError('hex must be a string', { field: 'hex', value: hex });
  }
  const digits = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]+$/.test(digits) || ![3, 4, 6, 8].includes(digits.length)) {
    throw new GfxFormatError('hex must be #rgb, #rgba, #rrggbb or #rrggbbaa', {
      field: 'hex',
      value: hex,
    });
  }
  const expand = (index) => Number.parseInt(digits[index], 16) / 15;
  if (digits.length <= 4) {
    return {
      r: expand(0),
      g: expand(1),
      b: expand(2),
      a: digits.length === 4 ? expand(3) : 1,
    };
  }
  const byte = (index) => Number.parseInt(digits.slice(index, index + 2), 16) / 255;
  return {
    r: byte(0),
    g: byte(2),
    b: byte(4),
    a: digits.length === 8 ? byte(6) : 1,
  };
}

/**
 * Format a colour as hex. Alpha is emitted only when it is not 1.
 * @param {Color} color
 * @param {{alpha?: boolean}} [options]
 * @returns {string}
 */
export function rgbToHex(color, options = {}) {
  const value = normalizeColor(color);
  const byte = (component) => Math.round(clamp01(component) * 255)
    .toString(16)
    .padStart(2, '0');
  const alpha = options.alpha ?? value.a < 1;
  return `#${byte(value.r)}${byte(value.g)}${byte(value.b)}${alpha ? byte(value.a) : ''}`;
}

/**
 * Linear sRGB to OKLab, Björn Ottosson's transform.
 * @param {{r: number, g: number, b: number}} linear
 * @returns {Oklab}
 */
export function linearRgbToOklab(linear) {
  const { r, g, b } = linear;
  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;
  const lRoot = Math.cbrt(l);
  const mRoot = Math.cbrt(m);
  const sRoot = Math.cbrt(s);
  return {
    L: 0.2104542553 * lRoot + 0.7936177850 * mRoot - 0.0040720468 * sRoot,
    a: 1.9779984951 * lRoot - 2.4285922050 * mRoot + 0.4505937099 * sRoot,
    b: 0.0259040371 * lRoot + 0.7827717662 * mRoot - 0.8086757660 * sRoot,
  };
}

/**
 * OKLab to linear sRGB. Values may fall outside `[0, 1]`; use `inSrgbGamut`
 * or `mapToGamut` before rendering.
 * @param {Oklab} lab
 * @returns {{r: number, g: number, b: number}}
 */
export function oklabToLinearRgb(lab) {
  const L = finite(lab.L, 'L');
  const a = finite(lab.a, 'a');
  const b = finite(lab.b, 'b');
  const lRoot = L + 0.3963377774 * a + 0.2158037573 * b;
  const mRoot = L - 0.1055613458 * a - 0.0638541728 * b;
  const sRoot = L - 0.0894841775 * a - 1.2914855480 * b;
  const l = lRoot ** 3;
  const m = mRoot ** 3;
  const s = sRoot ** 3;
  return {
    r: 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    g: -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    b: -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  };
}

/**
 * Encoded sRGB to OKLab.
 * @param {Color} color
 * @returns {Oklab}
 */
export function rgbToOklab(color) {
  const value = normalizeColor(color);
  return linearRgbToOklab({
    r: srgbToLinear(value.r),
    g: srgbToLinear(value.g),
    b: srgbToLinear(value.b),
  });
}

/**
 * OKLab to encoded sRGB, without gamut mapping.
 * @param {Oklab} lab
 * @returns {{r: number, g: number, b: number}}
 */
export function oklabToRgb(lab) {
  const linear = oklabToLinearRgb(lab);
  return {
    r: linearToSrgb(clamp01(linear.r)),
    g: linearToSrgb(clamp01(linear.g)),
    b: linearToSrgb(clamp01(linear.b)),
  };
}

/**
 * OKLab to OKLCH: lightness, chroma and hue in degrees.
 * @param {Oklab} lab
 * @returns {Oklch}
 */
export function oklabToOklch(lab) {
  const chroma = Math.hypot(lab.a, lab.b);
  let hue = (Math.atan2(lab.b, lab.a) * 180) / Math.PI;
  if (hue < 0) hue += 360;
  return { L: lab.L, C: chroma, h: hue };
}

/**
 * OKLCH to OKLab.
 * @param {Oklch} lch
 * @returns {Oklab}
 */
export function oklchToOklab(lch) {
  const radians = (finite(lch.h, 'h') * Math.PI) / 180;
  const chroma = finite(lch.C, 'C');
  return {
    L: finite(lch.L, 'L'),
    a: chroma * Math.cos(radians),
    b: chroma * Math.sin(radians),
  };
}

/**
 * Whether an OKLab colour is representable in sRGB.
 * @param {Oklab} lab
 * @param {number} [epsilon]
 * @returns {boolean}
 */
export function inSrgbGamut(lab, epsilon = 1e-6) {
  const linear = oklabToLinearRgb(lab);
  return linear.r >= -epsilon && linear.r <= 1 + epsilon &&
    linear.g >= -epsilon && linear.g <= 1 + epsilon &&
    linear.b >= -epsilon && linear.b <= 1 + epsilon;
}

/**
 * Reduce chroma until the colour fits in sRGB, preserving lightness and hue.
 *
 * This is a binary search on `C`, which keeps the perceptual identity of the
 * colour (its lightness and hue) while giving up saturation. It is simpler
 * than the CSS Color 4 gamut-mapping algorithm, which also has to preserve
 * local contrast; for UI gradients the difference is inaudible.
 *
 * @param {Oklch} lch
 * @param {{iterations?: number}} [options]
 * @returns {{color: Color, clipped: boolean}}
 */
export function mapToGamut(lch, options = {}) {
  const lightness = inRange(lch.L, 0, 1, 'L');
  const hue = finite(lch.h, 'h');
  let chroma = Math.max(0, finite(lch.C, 'C'));
  if (inSrgbGamut(oklchToOklab({ L: lightness, C: chroma, h: hue }))) {
    const rgb = oklabToRgb(oklchToOklab({ L: lightness, C: chroma, h: hue }));
    return { color: { ...rgb, a: 1 }, clipped: false };
  }
  const iterations = options.iterations ?? 24;
  let low = 0;
  let high = chroma;
  for (let index = 0; index < iterations; index += 1) {
    const middle = (low + high) / 2;
    if (inSrgbGamut(oklchToOklab({ L: lightness, C: middle, h: hue }))) low = middle;
    else high = middle;
  }
  chroma = low;
  const rgb = oklabToRgb(oklchToOklab({ L: lightness, C: chroma, h: hue }));
  return { color: { ...rgb, a: 1 }, clipped: true };
}

/**
 * Straight sRGB interpolation, the CSS default for legacy gradients.
 * @param {Color} from
 * @param {Color} to
 * @param {number} t
 * @returns {Color}
 */
export function mixSrgb(from, to, t) {
  const left = normalizeColor(from, 'from');
  const right = normalizeColor(to, 'to');
  const amount = inRange(t, 0, 1, 't');
  return {
    r: left.r + (right.r - left.r) * amount,
    g: left.g + (right.g - left.g) * amount,
    b: left.b + (right.b - left.b) * amount,
    a: left.a + (right.a - left.a) * amount,
  };
}

/**
 * Light-linear interpolation: physically correct for mixing light, and the
 * right choice for additive effects rather than for UI chrome.
 * @param {Color} from
 * @param {Color} to
 * @param {number} t
 * @returns {Color}
 */
export function mixLinearRgb(from, to, t) {
  const left = normalizeColor(from, 'from');
  const right = normalizeColor(to, 'to');
  const amount = inRange(t, 0, 1, 't');
  const channel = (a, b) => linearToSrgb(
    srgbToLinear(a) + (srgbToLinear(b) - srgbToLinear(a)) * amount,
  );
  return {
    r: channel(left.r, right.r),
    g: channel(left.g, right.g),
    b: channel(left.b, right.b),
    a: left.a + (right.a - left.a) * amount,
  };
}

/**
 * Perceptual interpolation in OKLab.
 *
 * Lightness, a and b are interpolated independently, which keeps the midpoint
 * as bright as the endpoints instead of dipping through grey.
 *
 * @param {Color} from
 * @param {Color} to
 * @param {number} t
 * @returns {Color}
 */
export function mixOklab(from, to, t) {
  const left = normalizeColor(from, 'from');
  const right = normalizeColor(to, 'to');
  const amount = inRange(t, 0, 1, 't');
  const a = rgbToOklab(left);
  const b = rgbToOklab(right);
  const lab = {
    L: a.L + (b.L - a.L) * amount,
    a: a.a + (b.a - a.a) * amount,
    b: a.b + (b.b - a.b) * amount,
  };
  const mapped = mapToGamut(oklabToOklch(lab));
  return { ...mapped.color, a: left.a + (right.a - left.a) * amount };
}

/**
 * Perceptual interpolation in OKLCH along the shorter hue arc.
 *
 * Hue is an angle, so naive interpolation from 350° to 10° sweeps 340° the
 * wrong way. Achromatic endpoints have no meaningful hue and borrow the other
 * endpoint's, which avoids the grey-to-colour fade rotating through red.
 *
 * @param {Color} from
 * @param {Color} to
 * @param {number} t
 * @returns {Color}
 */
export function mixOklch(from, to, t) {
  const left = normalizeColor(from, 'from');
  const right = normalizeColor(to, 'to');
  const amount = inRange(t, 0, 1, 't');
  const a = oklabToOklch(rgbToOklab(left));
  const b = oklabToOklch(rgbToOklab(right));
  const achromatic = 1e-4;
  let hueA = a.h;
  let hueB = b.h;
  if (a.C < achromatic) hueA = hueB;
  if (b.C < achromatic) hueB = hueA;
  let delta = hueB - hueA;
  if (delta > 180) delta -= 360;
  if (delta < -180) delta += 360;
  const mixed = {
    L: a.L + (b.L - a.L) * amount,
    C: a.C + (b.C - a.C) * amount,
    h: (hueA + delta * amount + 360) % 360,
  };
  const mapped = mapToGamut(mixed);
  return { ...mapped.color, a: left.a + (right.a - left.a) * amount };
}

/**
 * Replace the alpha channel.
 * @param {Color} color
 * @param {number} alpha
 * @returns {Color}
 */
export function withAlpha(color, alpha) {
  return { ...normalizeColor(color), a: inRange(alpha, 0, 1, 'alpha') };
}

/**
 * Source-over compositing of a translucent foreground onto an opaque
 * background, in straight (non-premultiplied) alpha.
 *
 * `C = C_f a_f + C_b a_b (1 - a_f)` and `a = a_f + a_b (1 - a_f)`.
 *
 * @param {Color} foreground
 * @param {Color} background
 * @returns {Color}
 */
export function compositeOver(foreground, background) {
  const top = normalizeColor(foreground, 'foreground');
  const bottom = normalizeColor(background, 'background');
  const alpha = top.a + bottom.a * (1 - top.a);
  if (alpha === 0) return { r: 0, g: 0, b: 0, a: 0 };
  return {
    r: (top.r * top.a + bottom.r * bottom.a * (1 - top.a)) / alpha,
    g: (top.g * top.a + bottom.g * bottom.a * (1 - top.a)) / alpha,
    b: (top.b * top.a + bottom.b * bottom.a * (1 - top.a)) / alpha,
    a: alpha,
  };
}

/**
 * WCAG relative luminance: `0.2126 R + 0.7152 G + 0.0722 B` on linear light.
 * @param {Color} color
 * @returns {number}
 */
export function relativeLuminance(color) {
  const value = normalizeColor(color);
  return 0.2126 * srgbToLinear(value.r) +
    0.7152 * srgbToLinear(value.g) +
    0.0722 * srgbToLinear(value.b);
}

/**
 * WCAG contrast ratio, `(L₁ + 0.05) / (L₂ + 0.05)` with the lighter first.
 * Ranges from 1 (identical) to 21 (black on white).
 * @param {Color} a
 * @param {Color} b
 * @returns {number}
 */
export function contrastRatio(a, b) {
  const first = relativeLuminance(a);
  const second = relativeLuminance(b);
  const lighter = Math.max(first, second);
  const darker = Math.min(first, second);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * WCAG conformance level for a contrast ratio.
 * @param {number} ratio
 * @param {{largeText?: boolean}} [options]
 * @returns {'AAA'|'AA'|'AA-large'|'fail'}
 */
export function wcagLevel(ratio, options = {}) {
  const value = finite(ratio, 'ratio');
  if (value < 1) {
    throw new GfxRangeError('contrast ratio cannot be below 1', { field: 'ratio', value });
  }
  if (options.largeText) {
    if (value >= 4.5) return 'AAA';
    if (value >= 3) return 'AA';
    return 'fail';
  }
  if (value >= 7) return 'AAA';
  if (value >= 4.5) return 'AA';
  return 'fail';
}

/**
 * D65 XYZ to CIE Lab.
 * @param {{x: number, y: number, z: number}} xyz
 * @returns {{L: number, a: number, b: number}}
 */
export function xyzToLab(xyz) {
  const epsilon = 216 / 24389;
  const kappa = 24389 / 27;
  const white = { x: 0.95047, y: 1, z: 1.08883 };
  const f = (value, reference) => {
    const ratio = value / reference;
    return ratio > epsilon ? Math.cbrt(ratio) : (kappa * ratio + 16) / 116;
  };
  const fx = f(xyz.x, white.x);
  const fy = f(xyz.y, white.y);
  const fz = f(xyz.z, white.z);
  return { L: 116 * fy - 16, a: 500 * (fx - fy), b: 200 * (fy - fz) };
}

/**
 * Encoded sRGB to CIE Lab (D65).
 * @param {Color} color
 * @returns {{L: number, a: number, b: number}}
 */
export function rgbToLab(color) {
  const value = normalizeColor(color);
  const r = srgbToLinear(value.r);
  const g = srgbToLinear(value.g);
  const b = srgbToLinear(value.b);
  return xyzToLab({
    x: 0.4124564 * r + 0.3575761 * g + 0.1804375 * b,
    y: 0.2126729 * r + 0.7151522 * g + 0.0721750 * b,
    z: 0.0193339 * r + 0.1191920 * g + 0.9503041 * b,
  });
}

/**
 * CIE76 colour difference, the Euclidean distance in CIE Lab.
 * @param {Color} a
 * @param {Color} b
 * @returns {number} ΔE
 */
export function deltaE76(a, b) {
  const left = rgbToLab(a);
  const right = rgbToLab(b);
  return Math.hypot(left.L - right.L, left.a - right.a, left.b - right.b);
}

/**
 * Euclidean distance in OKLab. One unit is roughly one just-noticeable
 * difference at mid-lightness, though that is a rule of thumb rather than a
 * calibrated threshold.
 * @param {Color} a
 * @param {Color} b
 * @returns {number}
 */
export function oklabDistance(a, b) {
  const left = rgbToOklab(a);
  const right = rgbToOklab(b);
  return Math.hypot(left.L - right.L, left.a - right.a, left.b - right.b);
}

/**
 * Shift lightness in OKLCH while keeping hue and chroma.
 * @param {Color} color
 * @param {number} delta change in L, `[-1, 1]`
 * @returns {Color}
 */
export function adjustLightness(color, delta) {
  const value = normalizeColor(color);
  const lch = oklabToOklch(rgbToOklab(value));
  const mapped = mapToGamut({ ...lch, L: clamp01(lch.L + finite(delta, 'delta')) });
  return { ...mapped.color, a: value.a };
}

/**
 * Shift chroma in OKLCH while keeping lightness and hue.
 * @param {Color} color
 * @param {number} delta
 * @returns {Color}
 */
export function adjustChroma(color, delta) {
  const value = normalizeColor(color);
  const lch = oklabToOklch(rgbToOklab(value));
  const mapped = mapToGamut({ ...lch, C: Math.max(0, lch.C + finite(delta, 'delta')) });
  return { ...mapped.color, a: value.a };
}

/**
 * Rotate hue in OKLCH.
 * @param {Color} color
 * @param {number} degrees
 * @returns {Color}
 */
export function adjustHue(color, degrees) {
  const value = normalizeColor(color);
  const lch = oklabToOklch(rgbToOklab(value));
  const mapped = mapToGamut({ ...lch, h: (((lch.h + finite(degrees, 'degrees')) % 360) + 360) % 360 });
  return { ...mapped.color, a: value.a };
}
