/**
 * 2D graphics math: Bezier curves, colour, depth and geometry.
 *
 * This is the pure-arithmetic layer a renderer or an input system builds on.
 * It owns no pixels, no canvases and no fonts:
 *
 * - `bezier.js` evaluates, splits, differentiates, measures, flattens and
 *   fits Bezier curves.
 * - `color.js` converts between sRGB, linear RGB, OKLab/OKLCH and CIE Lab, and
 *   interpolates perceptually. Components are normalised to `[0, 1]`.
 * - `primaries.js` owns the RGB spaces beyond sRGB (Display-P3, DCI-P3,
 *   BT.2020, Adobe RGB, ProPhoto, ACES AP1), builds their matrices from the
 *   primaries and adapts between white points (Bradford by default).
 * - `transfer.js` owns the display transfer functions beyond sRGB: gamma 2.2,
 *   PQ (SMPTE ST 2084, absolute cd/m²) and HLG (BT.2100), plus tone mapping.
 * - `depth.js` quantises to a channel depth and dithers: ordered Bayer,
 *   hashed noise, temporal noise and error diffusion.
 * - `yuv.js` converts RGB to YUV/YCbCr with BT.601/709/2020/SMPTE 240M luma,
 *   full and limited range, and 4:4:4/4:2:2/4:2:0 chroma subsampling.
 * - `icc.js` parses ICC profiles read-only and evaluates matrix-shaper and
 *   `mft1`/`mft2`/`mAB`/`mBA` transforms against a D50 PCS.
 * - `geometry.js` covers distances, hit tests, polygons, rectangles and
 *   Catmull-Rom splines.
 *
 * Rasterisation lives in `lib/svg/raster.js` and `lib/render/`; the SVG parser
 * keeps its own number and affine transform parsing in `lib/svg/`, and
 * `lib/svg/color.js` owns CSS/SVG paint *syntax* (named colours, `rgb()`,
 * `hsl()`, `url(#id)`) with 8-bit channels. This module is the arithmetic
 * those pipelines call: hex is accepted as a convenience, nothing else is
 * parsed.
 *
 * ```js
 * import {
 *   bezierPoint, bezierLengthMap, mixOklch, contrastRatio,
 *   pqFromNits, quantizeColor, ditherPlane,
 *   convertRgbSpace, rgbToYCbCr, parseIccProfile, iccRgbToLinearSrgb,
 * } from './lib/gfx/index.js';
 * ```
 */

export { GfxError, GfxFormatError, GfxRangeError, GfxUnsupportedError } from '../errors.js';
export * from './bezier.js';
export * from './color.js';
export * from './primaries.js';
export * from './transfer.js';
export * from './depth.js';
export * from './yuv.js';
export * from './icc.js';
export * from './geometry.js';
