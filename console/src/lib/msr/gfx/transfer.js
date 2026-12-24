/**
 * Display transfer functions: gamma, PQ (SMPTE ST 2084) and HLG (BT.2100).
 *
 * The sRGB curve in `color.js` is the *encoded* SDR curve. It is not the only
 * one: HDR displays use fundamentally different mappings from code value to
 * light. This module owns those, plus the absolute-luminance conversions and a
 * pair of tone-mapping operators for the SDR display case.
 *
 * Three different things are called "gamma" and they are not interchangeable:
 *
 * - The **sRGB transfer function** (`color.js`) is piecewise, with a linear toe
 *   below 0.04045. It is what a stylesheet value means.
 * - **Gamma 2.2** is the one-parameter approximation of it, historically used
 *   for SDR video and still the right model for a generic panel response.
 * - The **HLG system gamma** is a display-dependent exponent,
 *   `1.2 + 0.42 log10(Lw / 1000)`, applied to the OETF-decoded signal. It is
 *   not a file-format gamma at all; it adapts the scene-referred signal to the
 *   display's peak luminance.
 *
 * PQ is none of the above. It is an absolute mapping from code value to
 * luminance in cd/m², designed so that 10-bit PQ steps are roughly one
 * just-noticeable difference across 0–10 000 cd/m².
 *
 * References: SMPTE ST 2084 (PQ), ITU-R BT.2100 and BT.2390 (HLG and its
 * system gamma), IEC 61966-2-1 (sRGB), ITU-R BT.1886 (SDR display gamma).
 */

import { GfxFormatError } from '../errors.js';
import { finite, inRange, positive } from './validate.js';

/** Peak luminance of the PQ curve, in cd/m². */
export const PQ_PEAK_NITS = 10000;

/** ST 2084 constants, as exact rationals evaluated once. */
const PQ_M1 = 2610 / 16384;
const PQ_M2 = (2523 / 4096) * 128;
const PQ_C1 = 3424 / 4096;
const PQ_C2 = (2413 / 4096) * 32;
const PQ_C3 = (2392 / 4096) * 32;

/** BT.2100 HLG OETF constants. `HLG_B` and `HLG_C` are derived from `HLG_A`. */
export const HLG_A = 0.17883277;
/** `1 - 4a`, the HLG log breakpoint offset. */
export const HLG_B = 0.28466892;
/** `0.5 - a ln(4a)`, the HLG log offset. */
export const HLG_C = 0.55991073;

/** The luminance at which the HLG system gamma is exactly 1.2. */
export const HLG_REFERENCE_NITS = 1000;

/**
 * Encode absolute luminance with the PQ curve.
 *
 * `E' = ((c1 + c2 Y^m1) / (1 + c3 Y^m1))^m2` with `Y = L / 10000`.
 *
 * @param {number} nits cd/m², in `[0, 10000]`
 * @returns {number} normalized signal in `[0, 1]`
 */
export function pqFromNits(nits) {
  const luminance = inRange(nits, 0, PQ_PEAK_NITS, 'nits');
  const y = luminance / PQ_PEAK_NITS;
  const power = y ** PQ_M1;
  return ((PQ_C1 + PQ_C2 * power) / (1 + PQ_C3 * power)) ** PQ_M2;
}

/**
 * Decode a PQ signal to absolute luminance.
 *
 * @param {number} encoded normalized signal in `[0, 1]`
 * @returns {number} cd/m²
 */
export function pqToNits(encoded) {
  const signal = inRange(encoded, 0, 1, 'encoded');
  const power = signal ** (1 / PQ_M2);
  const numerator = Math.max(power - PQ_C1, 0);
  const denominator = PQ_C2 - PQ_C3 * power;
  if (denominator <= 0) return PQ_PEAK_NITS;
  return (numerator / denominator) ** (1 / PQ_M1) * PQ_PEAK_NITS;
}

/**
 * Treat a display-linear value as `1.0 = peakNits` and PQ-encode it.
 *
 * This is the bridge a compositor needs: linear light in, a 10-bit code out.
 *
 * @param {number} linear
 * @param {{peakNits?: number}} [options]
 * @returns {number}
 */
export function displayLinearToPq(linear, options = {}) {
  const peak = positive(options.peakNits ?? PQ_PEAK_NITS, 'peakNits');
  return pqFromNits(finite(linear, 'linear') * peak);
}

/**
 * Inverse of `displayLinearToPq`.
 * @param {number} encoded
 * @param {{peakNits?: number}} [options]
 * @returns {number} display-linear, `1.0` at the peak
 */
export function pqToDisplayLinear(encoded, options = {}) {
  const peak = positive(options.peakNits ?? PQ_PEAK_NITS, 'peakNits');
  return pqToNits(encoded) / peak;
}

/**
 * BT.2100 HLG opto-electronic transfer function: scene linear to signal.
 *
 * ```
 * E' = √(3E)                          E ≤ 1/12
 * E' = a ln(12E - b) + c              E > 1/12
 * ```
 *
 * The breakpoint is chosen so both branches meet at `E' = 0.5`.
 *
 * @param {number} sceneLinear
 * @returns {number}
 */
export function hlgEncode(sceneLinear) {
  const value = inRange(sceneLinear, 0, 1, 'sceneLinear');
  return value <= 1 / 12
    ? Math.sqrt(3 * value)
    : HLG_A * Math.log(12 * value - HLG_B) + HLG_C;
}

/**
 * Inverse HLG OETF: signal to scene linear.
 * @param {number} signal
 * @returns {number}
 */
export function hlgDecode(signal) {
  const value = inRange(signal, 0, 1, 'signal');
  return value <= 0.5
    ? (value * value) / 3
    : (Math.exp((value - HLG_C) / HLG_A) + HLG_B) / 12;
}

/**
 * HLG system gamma for a display peak luminance.
 *
 * `γ = 1.2 + 0.42 log10(Lw / 1000)`, so 1000 cd/m² displays use exactly 1.2
 * and a 4000 cd/m² display uses about 1.45. Below roughly 100 cd/m² the
 * formula would give less than 1; it is clamped at 1 because a display cannot
 * undo the scene-to-display mapping further than linear.
 *
 * @param {number} [peakNits]
 * @returns {number}
 */
export function hlgSystemGamma(peakNits = HLG_REFERENCE_NITS) {
  const peak = positive(peakNits, 'peakNits');
  return Math.max(1, 1.2 + 0.42 * Math.log10(peak / HLG_REFERENCE_NITS));
}

/**
 * HLG EOTF: signal to display-linear light, `1.0` at the display peak.
 *
 * `Fd = OETF⁻¹(E')^γ`; the exponent is what makes HLG display-adaptive.
 *
 * @param {number} signal
 * @param {{peakNits?: number}} [options]
 * @returns {number}
 */
export function hlgToDisplayLinear(signal, options = {}) {
  const peak = positive(options.peakNits ?? HLG_REFERENCE_NITS, 'peakNits');
  return hlgDecode(signal) ** hlgSystemGamma(peak);
}

/**
 * HLG signal to absolute luminance in cd/m².
 * @param {number} signal
 * @param {{peakNits?: number}} [options]
 * @returns {number}
 */
export function hlgToNits(signal, options = {}) {
  const peak = positive(options.peakNits ?? HLG_REFERENCE_NITS, 'peakNits');
  return peak * hlgToDisplayLinear(signal, { peakNits: peak });
}

/**
 * Encode display-linear light with a pure power law.
 *
 * Gamma 2.2 is the classic SDR approximation; it is *not* the sRGB curve and
 * the two differ by up to about one code at 8 bits.
 *
 * @param {number} linear
 * @param {number} [gamma]
 * @returns {number}
 */
export function gammaEncode(linear, gamma = 2.2) {
  const value = inRange(linear, 0, 1, 'linear');
  const exponent = positive(gamma, 'gamma');
  return value ** (1 / exponent);
}

/**
 * Decode a pure power-law encoded value.
 * @param {number} encoded
 * @param {number} [gamma]
 * @returns {number}
 */
export function gammaDecode(encoded, gamma = 2.2) {
  const value = inRange(encoded, 0, 1, 'encoded');
  return value ** positive(gamma, 'gamma');
}

/**
 * Clip absolute luminance to a display and return display-linear light.
 *
 * The honest baseline for HDR-to-SDR: everything above the peak becomes white,
 * so highlights lose all structure. Use it as the comparison, not the answer.
 *
 * @param {number} nits
 * @param {number} peakNits
 * @returns {number} `[0, 1]`
 */
export function clipToneMap(nits, peakNits) {
  const value = finite(nits, 'nits');
  const peak = positive(peakNits, 'peakNits');
  if (value <= 0) return 0;
  return Math.min(1, value / peak);
}

/**
 * Reinhard tone mapping, extended by a reference white.
 *
 * `L_d = x / (1 + x)` with `x = L / whiteNits`. It is monotone, never clips,
 * and maps the reference white to exactly 0.5, which is why it is the standard
 * first comparison when adding HDR support. The cost is that mid-tones get
 * darker as the source range grows.
 *
 * @param {number} nits
 * @param {{whiteNits?: number}} [options]
 * @returns {number} display-linear `[0, 1)`
 */
export function reinhardToneMap(nits, options = {}) {
  const value = finite(nits, 'nits');
  const white = positive(options.whiteNits ?? 1000, 'whiteNits');
  if (value <= 0) return 0;
  const scaled = value / white;
  return scaled / (1 + scaled);
}

/**
 * Relative luminance of a display-linear colour, in cd/m².
 *
 * Uses the Rec.709 luma weights, which match the sRGB primaries used by
 * `color.js`. BT.2020 has different weights and primaries and is not modelled
 * here yet.
 *
 * @param {number[]} linearRgb three components, `1.0 = peakNits`
 * @param {number} peakNits
 * @returns {number}
 */
export function linearRgbToNits(linearRgb, peakNits) {
  if (!Array.isArray(linearRgb) || linearRgb.length !== 3) {
    throw new GfxFormatError('linearRgb must have three components', {
      field: 'linearRgb',
      value: linearRgb,
    });
  }
  const peak = positive(peakNits, 'peakNits');
  const [r, g, b] = linearRgb.map((value, index) => finite(value, `linearRgb[${index}]`));
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) * peak;
}

/**
 * Luminance width of the PQ code that contains `nits`.
 *
 * Useful for checking that an HDR ramp actually has the levels it claims: this
 * reports how many cd/m² separate one code from the next at that brightness.
 * PQ is not uniform in luminance, so the answer depends strongly on the level:
 * at 10 bits the step is a few thousandths of a nit in the shadows and tens of
 * nits near peak.
 *
 * @param {number} nits
 * @param {number} bits
 * @returns {number} luminance difference between adjacent codes, cd/m²
 */
export function pqStepAt(nits, bits) {
  const luminance = inRange(nits, 0, PQ_PEAK_NITS, 'nits');
  const levels = 2 ** inRange(bits, 1, 16, 'bits') - 1;
  const code = Math.min(levels - 1, Math.floor(pqFromNits(luminance) * levels));
  return pqToNits((code + 1) / levels) - pqToNits(code / levels);
}

/**
 * Whether a luminance range survives as more than one code at `bits`.
 * @param {number} fromNits
 * @param {number} toNits
 * @param {number} bits
 * @returns {boolean}
 */
export function pqDistinguishable(fromNits, toNits, bits) {
  const from = inRange(fromNits, 0, PQ_PEAK_NITS, 'fromNits');
  const to = inRange(toNits, 0, PQ_PEAK_NITS, 'toNits');
  const levels = 2 ** inRange(bits, 1, 16, 'bits') - 1;
  return Math.abs(pqFromNits(to) - pqFromNits(from)) * levels >= 1;
}

/**
 * Inverse of `gammaEncode` for a display-linear value, rounded to `bits`.
 * Convenience for writing SDR output after tone mapping.
 * @param {number} linear
 * @param {{bits?: number, gamma?: number}} [options]
 * @returns {number}
 */
export function quantizedGammaEncode(linear, options = {}) {
  const bits = options.bits ?? 8;
  const levels = 2 ** inRange(bits, 1, 16, 'bits') - 1;
  return Math.round(gammaEncode(linear, options.gamma ?? 2.2) * levels) / levels;
}
