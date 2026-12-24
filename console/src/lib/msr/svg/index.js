/**
 * Portable SVG reader, paint model, rasterizer and text renderer.
 *
 *   const surface = renderSvg(source, { fonts });
 *   surface.toRGBA();            // straight RGBA pixels
 *   renderSvgToFramebuffer(src); // BGRA bytes for a GOP framebuffer
 *
 * The public surface is intentionally small: parse, style, geometry, strokes,
 * rasterization, fonts/text and the renderer. Every unsupported SVG feature
 * throws `SvgError` with a line/column instead of producing a blank image.
 */

export { SvgError, failAtElement } from '../errors.js';

export {
  parseNumber,
  parseNumberList,
  parseLength,
  parseNonNegativeLength,
  parseOpacity,
  clamp01,
} from './numbers.js';

export {
  BLACK,
  WHITE,
  TRANSPARENT,
  NAMED_COLORS,
  parseColor,
  parsePaint,
  formatColor,
} from './color.js';

export {
  IDENTITY,
  multiply,
  applyMatrix,
  isIdentity,
  translation,
  scaling,
  rotation,
  parseTransform,
  maximumScale,
  transformSegments,
} from './transform.js';

export {
  parsePathData,
  arcToCubics,
  flattenPath,
  contourBounds,
  transformContours,
} from './path.js';

export {
  rectSegments,
  roundedRectSegments,
  ellipseSegments,
  lineSegments,
  polylineSegments,
  parsePoints,
} from './shapes.js';

export { strokeContours, dashContours } from './stroke.js';

export { Surface } from './raster.js';

export {
  SvgDocument,
  SvgNode,
  SvgElement,
  SvgText,
  parseSvg,
  decodeEntities,
} from './parse.js';

export {
  initialStyle,
  prepareStyleSheets,
  styleFor,
  INHERITED,
  PRESENTATION_ATTRIBUTES,
} from './style.js';

export {
  FontFace,
  FontCollection,
  createFontCollection,
  layoutText,
  glyphToSegments,
} from './text.js';

export {
  renderSvg,
  renderSvgToRGBA,
  renderSvgToFramebuffer,
} from './render.js';
