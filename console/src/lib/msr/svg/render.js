/**
 * SVG renderer: document tree -> anti-aliased RGBA surface.
 *
 * The renderer walks the strict XML tree produced by `parse.js`, resolves the
 * CSS/presentation-attribute cascade through `style.js`, flattens every shape
 * into device-space contours and fills them with the scanline rasterizer.
 *
 * Features intentionally outside this subset are rejected with the element's
 * line/column instead of being approximated: paint servers (gradients and
 * patterns), masks, filters, clip paths, nested `<svg>`, `<image>`,
 * `<foreignObject>`, `<switch>` and `<script>`. Group opacity is implemented
 * with an offscreen surface so a translucent group composites as one unit.
 */

import { SvgError, atElement, failAtElement } from '../errors.js';
import { parseSvg, SvgDocument } from './parse.js';
import { prepareStyleSheets, styleFor, initialStyle } from './style.js';
import { parseLength, parseNonNegativeLength, parseNumberList } from './numbers.js';
import {
  IDENTITY,
  multiply,
  parseTransform,
  translation,
  maximumScale,
} from './transform.js';
import { parsePathData, flattenPath, transformContours } from './path.js';
import {
  ellipseSegments,
  lineSegments,
  parsePoints,
  polylineSegments,
  rectSegments,
  roundedRectSegments,
} from './shapes.js';
import { strokeContours } from './stroke.js';
import { Surface } from './raster.js';
import { FontCollection, layoutText } from './text.js';

/** Elements that never render on their own. */
const NON_RENDERING = new Set([
  'defs', 'symbol', 'style', 'title', 'desc', 'metadata', 'view',
  'lineargradient', 'radialgradient', 'pattern', 'filter', 'mask',
  'clippath', 'marker', 'solidcolor', 'meshgradient', 'hatch',
  'animate', 'animatemotion', 'animatetransform', 'set', 'mpath', 'discard',
]);

/** Elements that must fail rather than silently disappear. */
const REJECTED = new Set([
  'image', 'foreignobject', 'switch', 'script', 'textpath', 'tref',
  'iframe', 'video', 'audio', 'canvas',
]);

const SHAPES = new Set(['rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'path']);

/** Canonical spelling of every element this renderer understands. */
const CANONICAL_NAMES = new Map([
  ['svg', 'svg'], ['g', 'g'], ['a', 'a'], ['use', 'use'], ['text', 'text'],
  ['tspan', 'tspan'], ['rect', 'rect'], ['circle', 'circle'],
  ['ellipse', 'ellipse'], ['line', 'line'], ['polyline', 'polyline'],
  ['polygon', 'polygon'], ['path', 'path'], ['defs', 'defs'],
  ['symbol', 'symbol'], ['style', 'style'], ['title', 'title'],
  ['desc', 'desc'], ['metadata', 'metadata'], ['view', 'view'],
  ['lineargradient', 'linearGradient'], ['radialgradient', 'radialGradient'],
  ['pattern', 'pattern'], ['filter', 'filter'], ['mask', 'mask'],
  ['clippath', 'clipPath'], ['marker', 'marker'], ['solidcolor', 'solidColor'],
  ['meshgradient', 'meshGradient'], ['hatch', 'hatch'], ['image', 'image'],
  ['foreignobject', 'foreignObject'], ['switch', 'switch'], ['script', 'script'],
  ['textpath', 'textPath'], ['tref', 'tref'], ['animate', 'animate'],
  ['animatemotion', 'animateMotion'], ['animatetransform', 'animateTransform'],
  ['set', 'set'], ['mpath', 'mpath'], ['discard', 'discard'],
  ['iframe', 'iframe'], ['video', 'video'], ['audio', 'audio'],
  ['canvas', 'canvas'],
]);

/**
 * Render an SVG document to an RGBA surface.
 *
 * @param {string|Uint8Array|ArrayBuffer|SvgDocument} input
 * @param {{
 *   width?:number, height?:number,
 *   viewport?:{width:number, height:number},
 *   background?:string|object|null,
 *   fonts?:FontCollection,
 *   samples?:number,
 *   tolerance?:number,
 *   maxUseDepth?:number,
 * }} [options]
 * @returns {Surface}
 */
export function renderSvg(input, options = {}) {
  const document = input instanceof SvgDocument ? input : parseSvg(input);
  const root = document.documentElement;
  if (!root) throw new SvgError('SVG document has no root element');

  const referenceViewport = options.viewport ?? { width: 300, height: 150 };
  const viewBox = parseViewBox(root);
  const width = outputSize(root.getAttribute('width'), 'x',
    options.width ?? options.viewport?.width, viewBox ? viewBox.width : 300,
    referenceViewport);
  const height = outputSize(root.getAttribute('height'), 'y',
    options.height ?? options.viewport?.height, viewBox ? viewBox.height : 150,
    referenceViewport);
  const surface = new Surface(width, height, {
    background: options.background ?? null,
    samples: options.samples,
  });

  const userViewport = viewBox
    ? { width: viewBox.width, height: viewBox.height }
    : { width, height };
  const styleContext = {
    styleRules: prepareStyleSheets(document),
    viewport: userViewport,
    rootFontSize: 16,
    currentColor: options.color,
  };

  const renderer = new Renderer(document, surface, {
    ...options,
    fonts: options.fonts ?? new FontCollection(),
    styleContext,
    userViewport,
    rootMatrix: rootMatrixFor(root, viewBox, width, height),
  });
  renderer.render();
  return surface;
}

/**
 * @param {any} root
 * @param {{x:number,y:number,width:number,height:number}|null} viewBox
 * @param {number} width
 * @param {number} height
 */
function rootMatrixFor(root, viewBox, width, height) {
  if (!viewBox) return IDENTITY;
  try {
    return viewBoxTransform(viewBox, width, height,
      root.getAttribute('preserveAspectRatio'));
  } catch (error) {
    throw atElement(error, root);
  }
}

/**
 * Render and return GOP-style BGRA bytes with an optional stride.
 * @param {string|Uint8Array|ArrayBuffer|SvgDocument} input
 * @param {object} [options]
 */
export function renderSvgToFramebuffer(input, options = {}) {
  const surface = renderSvg(input, options);
  return {
    width: surface.width,
    height: surface.height,
    data: surface.toFramebuffer({ stride: options.stride }),
  };
}

/**
 * Render and return straight RGBA pixels.
 * @param {string|Uint8Array|ArrayBuffer|SvgDocument} input
 * @param {object} [options]
 */
export function renderSvgToRGBA(input, options = {}) {
  return renderSvg(input, options).toImageData();
}

class Renderer {
  /**
   * @param {SvgDocument} document
   * @param {Surface} surface
   * @param {object} options
   */
  constructor(document, surface, options) {
    this.document = document;
    this.surface = surface;
    this.fonts = options.fonts;
    this.styleContext = options.styleContext;
    this.userViewport = options.userViewport;
    this.rootMatrix = options.rootMatrix ?? IDENTITY;
    this.tolerance = options.tolerance ?? 0.15;
    this.maxUseDepth = options.maxUseDepth ?? 16;
    /** @type {string[]} */
    this.useStack = [];
    this.root = document.documentElement;
  }

  render() {
    const initial = initialStyle(this.styleContext);
    this.renderNode(this.root, initial, this.rootMatrix, null, true);
  }

  /**
   * @param {any} element
   * @param {object} parentStyle
   * @param {number[]} ctm
   * @param {object|null} styleOverride
   * @param {boolean} [isRoot]
   */
  renderNode(element, parentStyle, ctm, styleOverride, isRoot = false) {
    const style = styleOverride ?? styleFor(element, parentStyle, this.styleContext);
    if (style.display === 'none') return;
    this.rejectUnsupportedStyles(element, style);

    let localCtm = ctm;
    const transform = element.getAttribute('transform');
    if (transform !== null && transform.trim() !== '') {
      try {
        localCtm = multiply(ctm, parseTransform(transform));
      } catch (error) {
        throw atElement(error, element);
      }
    }

    if (style.opacity < 1) {
      const offscreen = new Surface(this.surface.width, this.surface.height,
        { samples: this.surface.samples });
      const previous = this.surface;
      this.surface = offscreen;
      try {
        this.drawNode(element, style, localCtm, isRoot);
      } finally {
        this.surface = previous;
      }
      this.surface.composite(offscreen, style.opacity);
      return;
    }
    this.drawNode(element, style, localCtm, isRoot);
  }

  /**
   * @param {any} element
   * @param {object} style
   * @param {number[]} ctm
   * @param {boolean} isRoot
   */
  drawNode(element, style, ctm, isRoot) {
    const name = element.lowerName;
    if (this.isRootElement(element)) {
      if (!isRoot) failAtElement('nested <svg> elements are not supported', element);
      for (const child of element.children) {
        this.renderNode(child, style, ctm, null, false);
      }
      return;
    }
    if (name === 'svg') {
      failAtElement('nested <svg> elements are not supported', element);
    }
    const canonical = CANONICAL_NAMES.get(name);
    if (canonical && element.localName !== canonical) {
      failAtElement(
        `SVG element <${element.localName}> must be spelled <${canonical}>`, element);
    }
    if (NON_RENDERING.has(name)) {
      return;
    }
    if (REJECTED.has(name)) {
      failAtElement(`<${element.localName}> is not supported in SVG`, element);
    }
    if (SHAPES.has(name)) {
      this.renderShape(element, style, ctm);
      return;
    }
    if (name === 'text') {
      this.renderText(element, style, ctm);
      return;
    }
    if (name === 'g' || name === 'a') {
      for (const child of element.children) {
        this.renderNode(child, style, ctm, null, false);
      }
      return;
    }
    if (name === 'use') {
      this.renderUse(element, style, ctm);
      return;
    }
    if (name === 'tspan') {
      failAtElement('<tspan> must be inside <text>', element);
    }
    failAtElement(`unsupported SVG element <${name}>`, element);
  }

  /** @param {any} element */
  isRootElement(element) {
    return element === this.root;
  }

  /** @param {any} element @param {object} style */
  rejectUnsupportedStyles(element, style) {
    if (style.clipPath) failAtElement('clip-path is not supported', element);
    if (style.mask) failAtElement('masks are not supported', element);
    if (style.filter) failAtElement('filters are not supported', element);
    if (style.vectorEffect && style.vectorEffect !== 'none') {
      failAtElement(`vector-effect "${style.vectorEffect}" is not supported`, element);
    }
    for (const marker of ['marker-start', 'marker-mid', 'marker-end']) {
      const value = element.getAttribute(marker);
      if (value !== null && value.trim() !== '' && value.trim().toLowerCase() !== 'none') {
        failAtElement('markers are not supported', element);
      }
    }
  }

  /**
   * @param {any} element
   * @param {object} style
   * @param {number[]} ctm
   */
  renderShape(element, style, ctm) {
    if (style.visibility !== 'visible') return;
    const segments = this.shapeSegments(element);
    if (segments.length === 0) return;
    const maxScale = Math.max(maximumScale(ctm), 1e-9);
    const userTolerance = this.tolerance / maxScale;
    let contours;
    try {
      contours = flattenPath(segments, { tolerance: userTolerance });
    } catch (error) {
      throw atElement(error, element);
    }
    if (contours.length === 0) return;
    this.paintContours(contours, style, ctm, element, userTolerance);
  }

  /**
   * Fill and stroke contours that are already in user space.
   * @param {Array<object>} contours
   * @param {object} style
   * @param {number[]} ctm
   * @param {any} element
   * @param {number} userTolerance
   * @param {number} [extraOpacity]
   */
  paintContours(contours, style, ctm, element, userTolerance, extraOpacity = 1) {
    const fill = this.paintValue(style.fill, element);
    if (fill && style.fillOpacity > 0) {
      const device = transformContours(contours, ctm);
      this.surface.fillContours(device, fill, {
        fillRule: style.fillRule,
        opacity: style.fillOpacity * extraOpacity,
      });
    }

    const stroke = this.paintValue(style.stroke, element);
    if (stroke && style.strokeWidth > 0 && style.strokeOpacity > 0) {
      let polygons;
      try {
        polygons = strokeContours(contours, {
          width: style.strokeWidth,
          linecap: style.strokeLinecap,
          linejoin: style.strokeLinejoin,
          miterlimit: style.strokeMiterlimit,
          dasharray: style.strokeDasharray,
          dashoffset: style.strokeDashoffset,
          tolerance: userTolerance,
        });
      } catch (error) {
        throw atElement(error, element);
      }
      if (polygons.length > 0) {
        const device = polygons.map((points) => ({
          closed: true,
          points: points.map((point) => ({
            x: ctm[0] * point.x + ctm[2] * point.y + ctm[4],
            y: ctm[1] * point.x + ctm[3] * point.y + ctm[5],
          })),
        }));
        this.surface.fillContours(device, stroke, {
          fillRule: 'nonzero',
          opacity: style.strokeOpacity * extraOpacity,
        });
      }
    }
  }

  /**
   * @param {import('./color.js').Paint} paint
   * @param {any} element
   */
  paintValue(paint, element) {
    if (!paint) return null;
    if (paint.type === 'none') return null;
    if (paint.type === 'url') {
      failAtElement(`paint server url(#${paint.id}) is not supported`, element);
    }
    return paint.color;
  }

  /**
   * @param {any} element
   * @returns {Array<object>}
   */
  shapeSegments(element) {
    const lengthContext = (axis) => ({
      fontSize: 16,
      viewport: this.userViewport,
      rootFontSize: 16,
      axis,
    });
    const length = (name, axis, fallback = 0) => {
      const value = element.getAttribute(name);
      if (value === null || value.trim() === '') return fallback;
      try {
        return parseLength(value, lengthContext(axis), name);
      } catch (error) {
        throw atElement(error, element);
      }
    };
    const nonNegative = (name, axis, fallback = 0) => {
      const value = element.getAttribute(name);
      if (value === null || value.trim() === '') return fallback;
      try {
        return parseNonNegativeLength(value, lengthContext(axis), name);
      } catch (error) {
        throw atElement(error, element);
      }
    };

    try {
      switch (element.lowerName) {
        case 'rect': {
          const x = length('x', 'x');
          const y = length('y', 'y');
          const width = nonNegative('width', 'x');
          const height = nonNegative('height', 'y');
          const rxAttr = element.getAttribute('rx');
          const ryAttr = element.getAttribute('ry');
          let rx = rxAttr !== null && rxAttr.trim() !== ''
            ? nonNegative('rx', 'x') : null;
          let ry = ryAttr !== null && ryAttr.trim() !== ''
            ? nonNegative('ry', 'y') : null;
          if (rx === null && ry === null) return rectSegments(x, y, width, height);
          if (rx === null) rx = ry;
          if (ry === null) ry = rx;
          return roundedRectSegments(x, y, width, height, rx, ry);
        }
        case 'circle': {
          const cx = length('cx', 'x');
          const cy = length('cy', 'y');
          const r = nonNegative('r', 'diagonal');
          return ellipseSegments(cx, cy, r, r);
        }
        case 'ellipse': {
          const cx = length('cx', 'x');
          const cy = length('cy', 'y');
          const rx = nonNegative('rx', 'x');
          const ry = nonNegative('ry', 'y');
          return ellipseSegments(cx, cy, rx, ry);
        }
        case 'line':
          return lineSegments(length('x1', 'x'), length('y1', 'y'),
            length('x2', 'x'), length('y2', 'y'));
        case 'polyline':
        case 'polygon': {
          const source = element.getAttribute('points');
          if (source === null || source.trim() === '') return [];
          return polylineSegments(parsePoints(source), element.lowerName === 'polygon');
        }
        case 'path': {
          const data = element.getAttribute('d');
          if (data === null || data.trim() === '') return [];
          return parsePathData(data);
        }
        default:
          return [];
      }
    } catch (error) {
      throw atElement(error, element);
    }
  }

  /**
   * @param {any} element
   * @param {object} style
   * @param {number[]} ctm
   */
  renderText(element, style, ctm) {
    let layout;
    try {
      layout = layoutText(element, {
        fonts: this.fonts,
        style,
        styleContext: this.styleContext,
      });
    } catch (error) {
      throw atElement(error, element);
    }
    const maxScale = Math.max(maximumScale(ctm), 1e-9);
    const userTolerance = this.tolerance / maxScale;
    for (const run of layout.runs) {
      if (run.segments.length === 0) continue;
      let contours;
      try {
        contours = flattenPath(run.segments, { tolerance: userTolerance });
      } catch (error) {
        throw atElement(error, run.element ?? element);
      }
      if (contours.length === 0) continue;
      this.paintContours(contours, run.style, ctm, run.element ?? element,
        userTolerance, run.style.opacity ?? 1);
    }
  }

  /**
   * @param {any} element
   * @param {object} style
   * @param {number[]} ctm
   */
  renderUse(element, style, ctm) {
    const href = element.getAttribute('href') ?? element.getAttribute('xlink:href');
    if (href === null || href.trim() === '') {
      failAtElement('<use> requires an href', element);
    }
    const target = href.trim();
    if (!target.startsWith('#')) {
      failAtElement(`<use> href "${target}" must reference a fragment id`, element);
    }
    const id = target.slice(1);
    const referenced = this.document.getElementById(id);
    if (!referenced) failAtElement(`<use> references missing id "#${id}"`, element);
    if (this.useStack.length >= this.maxUseDepth) {
      failAtElement(`<use> nesting exceeds ${this.maxUseDepth}`, element);
    }
    if (this.useStack.includes(id)) {
      failAtElement(`<use> cycle detected at "#${id}"`, element);
    }

    const x = this.lengthAttribute(element, 'x', 'x');
    const y = this.lengthAttribute(element, 'y', 'y');
    let localCtm = multiply(ctm, translation(x, y));

    this.useStack.push(id);
    try {
      if (referenced.localName === 'symbol') {
        const symbolStyle = styleFor(referenced, style, this.styleContext);
        const box = parseViewBox(referenced);
        if (box) {
          const width = this.lengthAttribute(element, 'width', 'x',
            box.width, true);
          const height = this.lengthAttribute(element, 'height', 'y',
            box.height, true);
          try {
            localCtm = multiply(localCtm, viewBoxTransform(box, width, height,
              referenced.getAttribute('preserveAspectRatio')));
          } catch (error) {
            throw atElement(error, referenced);
          }
        }
        for (const child of referenced.children) {
          this.renderNode(child, symbolStyle, localCtm, null, false);
        }
      } else {
        this.renderNode(referenced, style, localCtm, null, false);
      }
    } finally {
      this.useStack.pop();
    }
  }

  /**
   * Parse a length attribute with a user-unit viewport.
   * @param {any} element
   * @param {string} name
   * @param {'x'|'y'|'diagonal'} axis
   * @param {number} [fallback]
   * @param {boolean} [nonNegative]
   */
  lengthAttribute(element, name, axis, fallback = 0, nonNegative = false) {
    const value = element.getAttribute(name);
    if (value === null || value.trim() === '') return fallback;
    const context = {
      fontSize: 16,
      viewport: this.userViewport,
      rootFontSize: 16,
      axis,
    };
    try {
      return nonNegative
        ? parseNonNegativeLength(value, context, name)
        : parseLength(value, context, name);
    } catch (error) {
      throw atElement(error, element);
    }
  }
}

/**
 * @param {any} root
 * @returns {{x:number, y:number, width:number, height:number}|null}
 */
function parseViewBox(root) {
  const value = root.getAttribute('viewBox');
  if (value === null || value.trim() === '') return null;
  let numbers;
  try {
    numbers = parseNumberList(value, 'viewBox');
  } catch (error) {
    throw atElement(error, root);
  }
  if (numbers.length !== 4) {
    failAtElement(`viewBox must have 4 numbers, got ${numbers.length}`, root);
  }
  const [x, y, width, height] = numbers;
  if (!(width > 0) || !(height > 0)) {
    failAtElement('viewBox width and height must be positive', root);
  }
  return { x, y, width, height };
}

/**
 * @param {string|null} attribute
 * @param {'x'|'y'} axis
 * @param {number|undefined} override
 * @param {number} fallback
 * @param {{width:number, height:number}} viewport
 */
function outputSize(attribute, axis, override, fallback, viewport) {
  if (typeof override === 'number' && Number.isFinite(override)) {
    return requirePositive(override, `output ${axis === 'x' ? 'width' : 'height'}`);
  }
  if (attribute !== null && attribute.trim() !== '') {
    const value = parseLength(attribute, { viewport, axis }, 'root size');
    return requirePositive(value, `root ${axis === 'x' ? 'width' : 'height'}`);
  }
  return requirePositive(fallback, `default ${axis === 'x' ? 'width' : 'height'}`);
}

/** @param {number} value @param {string} what */
function requirePositive(value, what) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new SvgError(`${what} must be positive, got ${value}`);
  }
  return Math.max(1, Math.round(value));
}

/**
 * @param {{x:number, y:number, width:number, height:number}} box
 * @param {number} width
 * @param {number} height
 * @param {string|null} preserveAspectRatio
 * @returns {number[]}
 */
function viewBoxTransform(box, width, height, preserveAspectRatio) {
  const aspect = parsePreserveAspectRatio(preserveAspectRatio);
  const scaleX = width / box.width;
  const scaleY = height / box.height;
  if (aspect.ax === 'none') {
    return [scaleX, 0, 0, scaleY, -box.x * scaleX, -box.y * scaleY];
  }
  const scale = aspect.mode === 'slice'
    ? Math.max(scaleX, scaleY)
    : Math.min(scaleX, scaleY);
  const extraX = width - box.width * scale;
  const extraY = height - box.height * scale;
  const tx = aspect.ax === 'Min' ? 0 : aspect.ax === 'Mid' ? extraX / 2 : extraX;
  const ty = aspect.ay === 'Min' ? 0 : aspect.ay === 'Mid' ? extraY / 2 : extraY;
  return [scale, 0, 0, scale, tx - box.x * scale, ty - box.y * scale];
}

/**
 * @param {string|null} value
 * @returns {{ax:string, ay:string, mode:'meet'|'slice'}}
 */
function parsePreserveAspectRatio(value) {
  if (value === null || value.trim() === '') {
    return { ax: 'Mid', ay: 'Mid', mode: 'meet' };
  }
  const tokens = value.trim().split(/\s+/);
  if (tokens[0] === 'defer') tokens.shift();
  const align = tokens.shift() ?? 'xMidYMid';
  if (align === 'none') {
    return {
      ax: 'none',
      ay: 'none',
      mode: 'meet',
    };
  }
  const match = /^x(Min|Mid|Max)Y(Min|Mid|Max)$/.exec(align);
  if (!match) {
    throw new SvgError(`unsupported preserveAspectRatio alignment "${align}"`);
  }
  const mode = tokens.shift() ?? 'meet';
  if (mode !== 'meet' && mode !== 'slice') {
    throw new SvgError(`unsupported preserveAspectRatio mode "${mode}"`);
  }
  if (tokens.length > 0) {
    throw new SvgError(`unexpected preserveAspectRatio token "${tokens[0]}"`);
  }
  return {
    ax: match[1],
    ay: match[2],
    mode,
  };
}

export { FontCollection, layoutText } from './text.js';
export { Surface } from './raster.js';
export { SvgError } from '../errors.js';
export { parseSvg } from './parse.js';
