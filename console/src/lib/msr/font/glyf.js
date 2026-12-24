/**
 * TrueType `glyf` parsing and SVG path conversion.
 *
 * Simple glyphs are decoded into contours of on/off-curve points. Composite
 * glyphs are resolved recursively, applying each component's translation and
 * 2x2 transform. Point-matching composites (as opposed to XY offsets) are
 * rejected explicitly: they are rare and silently guessing an attachment
 * point would corrupt the outline.
 *
 * `contoursToPath` emits quadratic SVG path commands (`M`, `L`, `Q`, `Z`) and
 * can flip the font's y-up coordinates into SVG's y-down space.
 */

import { FontError, readS16, readU16 } from './sfnt.js';

/** @param {string} message @returns {never} */
function fail(message) {
  throw new FontError(message);
}

/** @param {number} value */
function f2dot14(value) {
  return value / 16384;
}

/** @typedef {{x:number, y:number, onCurve:boolean}} Point */
/** @typedef {Point[]} Contour */
/** @typedef {{xMin:number, yMin:number, xMax:number, yMax:number}} Bbox */

/**
 * Parser for the glyph outlines in one font.
 */
export class GlyphParser {
  /**
   * @param {Uint8Array} glyf
   * @param {Uint32Array} loca
   * @param {{maxDepth?:number, cache?:boolean}} [options]
   */
  constructor(glyf, loca, options = {}) {
    this.glyf = glyf;
    this.loca = loca;
    this.maxDepth = options.maxDepth ?? 16;
    this.useCache = options.cache !== false;
    /** @type {Map<number, object>} */
    this.cache = new Map();
  }

  /** @param {number} glyphIndex */
  glyph(glyphIndex) {
    return this._parse(glyphIndex, 0, []);
  }

  /**
   * Flattened contours for one glyph.
   * @param {number} glyphIndex
   * @returns {Contour[]}
   */
  contours(glyphIndex) {
    return this.glyph(glyphIndex).contours;
  }

  /**
   * SVG path data for one glyph.
   * @param {number} glyphIndex
   * @param {object} [options] see `contoursToPath`
   */
  path(glyphIndex, options = {}) {
    return contoursToPath(this.contours(glyphIndex), options);
  }

  /**
   * @param {number} glyphIndex
   * @param {number} depth
   * @param {number[]} stack
   */
  _parse(glyphIndex, depth, stack) {
    if (!Number.isInteger(glyphIndex) || glyphIndex < 0 || glyphIndex + 1 >= this.loca.length) {
      fail(`glyph index ${glyphIndex} is out of range`);
    }
    const cached = this.useCache ? this.cache.get(glyphIndex) : undefined;
    if (cached) return cached;
    if (depth > this.maxDepth) {
      fail(`composite glyph nesting exceeds ${this.maxDepth} levels at glyph ${glyphIndex}`);
    }
    if (stack.includes(glyphIndex)) {
      fail(`composite glyph cycle: ${[...stack, glyphIndex].join(' -> ')}`);
    }

    const start = this.loca[glyphIndex];
    const end = this.loca[glyphIndex + 1];
    if (end < start || end > this.glyf.length) {
      fail(`glyph ${glyphIndex} has invalid loca offsets (${start}, ${end})`);
    }
    if (start === end) {
      const empty = {
        glyphIndex,
        numberOfContours: 0,
        bbox: { xMin: 0, yMin: 0, xMax: 0, yMax: 0 },
        contours: [],
        components: [],
      };
      if (this.useCache) this.cache.set(glyphIndex, empty);
      return empty;
    }

    const data = this.glyf;
    if (start + 10 > end) fail(`glyph ${glyphIndex} header is truncated`);
    const numberOfContours = readS16(data, start);
    const bbox = {
      xMin: readS16(data, start + 2),
      yMin: readS16(data, start + 4),
      xMax: readS16(data, start + 6),
      yMax: readS16(data, start + 8),
    };

    let result;
    if (numberOfContours >= 0) {
      result = this._parseSimple(glyphIndex, start + 10, end, numberOfContours, bbox);
    } else {
      result = this._parseComposite(glyphIndex, start + 10, end, depth, stack, bbox);
    }
    if (this.useCache) this.cache.set(glyphIndex, result);
    return result;
  }

  /**
   * @param {number} glyphIndex
   * @param {number} offset
   * @param {number} end
   * @param {number} numberOfContours
   * @param {Bbox} bbox
   */
  _parseSimple(glyphIndex, offset, end, numberOfContours, bbox) {
    const data = this.glyf;
    if (numberOfContours === 0) {
      return { glyphIndex, numberOfContours, bbox, contours: [], components: [] };
    }
    if (offset + numberOfContours * 2 + 2 > end) {
      fail(`glyph ${glyphIndex} endPtsOfContours is truncated`);
    }
    /** @type {number[]} */
    const endPoints = [];
    for (let i = 0; i < numberOfContours; i++) {
      endPoints.push(readU16(data, offset + i * 2));
    }
    offset += numberOfContours * 2;
    const instructionLength = readU16(data, offset);
    offset += 2;
    if (offset + instructionLength > end) fail(`glyph ${glyphIndex} instructions are truncated`);
    offset += instructionLength;

    const pointCount = endPoints[endPoints.length - 1] + 1;
    for (let i = 1; i < endPoints.length; i++) {
      if (endPoints[i] < endPoints[i - 1]) fail(`glyph ${glyphIndex} has unordered contour ends`);
    }

    /** @type {Uint8Array} */
    const flags = new Uint8Array(pointCount);
    for (let i = 0; i < pointCount;) {
      if (offset >= end) fail(`glyph ${glyphIndex} flags are truncated`);
      const flag = data[offset++];
      flags[i++] = flag;
      if (flag & 0x08) {
        if (offset >= end) fail(`glyph ${glyphIndex} repeat count is truncated`);
        let repeat = data[offset++];
        if (i + repeat > pointCount) fail(`glyph ${glyphIndex} flag repeat overflows points`);
        while (repeat-- > 0) flags[i++] = flag;
      }
    }

    const xs = new Int32Array(pointCount);
    let x = 0;
    for (let i = 0; i < pointCount; i++) {
      const flag = flags[i];
      if (flag & 0x02) {
        if (offset >= end) fail(`glyph ${glyphIndex} x coordinates are truncated`);
        const delta = data[offset++];
        x += flag & 0x10 ? delta : -delta;
      } else if (!(flag & 0x10)) {
        if (offset + 2 > end) fail(`glyph ${glyphIndex} x coordinates are truncated`);
        x += readS16(data, offset);
        offset += 2;
      }
      xs[i] = x;
    }

    const ys = new Int32Array(pointCount);
    let y = 0;
    for (let i = 0; i < pointCount; i++) {
      const flag = flags[i];
      if (flag & 0x04) {
        if (offset >= end) fail(`glyph ${glyphIndex} y coordinates are truncated`);
        const delta = data[offset++];
        y += flag & 0x20 ? delta : -delta;
      } else if (!(flag & 0x20)) {
        if (offset + 2 > end) fail(`glyph ${glyphIndex} y coordinates are truncated`);
        y += readS16(data, offset);
        offset += 2;
      }
      ys[i] = y;
    }

    /** @type {Contour[]} */
    const contours = [];
    let point = 0;
    for (const endPoint of endPoints) {
      /** @type {Contour} */
      const contour = [];
      for (; point <= endPoint; point++) {
        contour.push({
          x: xs[point],
          y: ys[point],
          onCurve: (flags[point] & 0x01) !== 0,
        });
      }
      contours.push(contour);
    }
    return { glyphIndex, numberOfContours, bbox, contours, components: [] };
  }

  /**
   * @param {number} glyphIndex
   * @param {number} offset
   * @param {number} end
   * @param {number} depth
   * @param {number[]} stack
   * @param {Bbox} bbox
   */
  _parseComposite(glyphIndex, offset, end, depth, stack, bbox) {
    const data = this.glyf;
    const components = [];
    /** @type {Contour[]} */
    const contours = [];
    let more = true;
    let guard = 0;
    while (more) {
      if (++guard > 4096) fail(`glyph ${glyphIndex} has too many components`);
      if (offset + 4 > end) fail(`glyph ${glyphIndex} component is truncated`);
      const flags = readU16(data, offset);
      const componentGlyph = readU16(data, offset + 2);
      offset += 4;

      let arg1;
      let arg2;
      if (flags & 0x0001) {
        if (offset + 4 > end) fail(`glyph ${glyphIndex} component arguments are truncated`);
        arg1 = readS16(data, offset);
        arg2 = readS16(data, offset + 2);
        offset += 4;
      } else {
        if (offset + 2 > end) fail(`glyph ${glyphIndex} component arguments are truncated`);
        arg1 = (data[offset] << 24) >> 24;
        arg2 = (data[offset + 1] << 24) >> 24;
        offset += 2;
      }
      if (!(flags & 0x0002)) {
        fail(`glyph ${glyphIndex} uses point-matching composite arguments, which are not supported`);
      }

      let a = 1;
      let b = 0;
      let c = 0;
      let d = 1;
      if (flags & 0x0008) {
        if (offset + 2 > end) fail(`glyph ${glyphIndex} component scale is truncated`);
        a = d = f2dot14(readS16(data, offset));
        offset += 2;
      } else if (flags & 0x0040) {
        if (offset + 4 > end) fail(`glyph ${glyphIndex} component scale is truncated`);
        a = f2dot14(readS16(data, offset));
        d = f2dot14(readS16(data, offset + 2));
        offset += 4;
      } else if (flags & 0x0080) {
        if (offset + 8 > end) fail(`glyph ${glyphIndex} component transform is truncated`);
        a = f2dot14(readS16(data, offset));
        b = f2dot14(readS16(data, offset + 2));
        c = f2dot14(readS16(data, offset + 4));
        d = f2dot14(readS16(data, offset + 6));
        offset += 8;
      }

      let dx = arg1;
      let dy = arg2;
      if ((flags & 0x0800) && !(flags & 0x1000)) {
        const scaledX = a * dx + c * dy;
        const scaledY = b * dx + d * dy;
        dx = scaledX;
        dy = scaledY;
      }

      const component = this._parse(componentGlyph, depth + 1, [...stack, glyphIndex]);
      components.push({
        glyphIndex: componentGlyph,
        flags,
        transform: { a, b, c, d, dx, dy },
      });
      for (const contour of component.contours) {
        contours.push(contour.map((point) => ({
          x: a * point.x + c * point.y + dx,
          y: b * point.x + d * point.y + dy,
          onCurve: point.onCurve,
        })));
      }
      more = (flags & 0x0020) !== 0;
    }
    return { glyphIndex, numberOfContours: -1, bbox, contours, components };
  }
}

/**
 * Convert contours to SVG path data.
 *
 * @param {Contour[]} contours
 * @param {{flipY?:boolean, scale?:number, x?:number, y?:number, precision?:number}} [options]
 * @returns {string}
 */
export function contoursToPath(contours, options = {}) {
  const flipY = options.flipY !== false;
  const scale = options.scale ?? 1;
  const offsetX = options.x ?? 0;
  const offsetY = options.y ?? 0;
  const precision = options.precision ?? 3;

  /** @param {Point} point */
  function transform(point) {
    return {
      x: point.x * scale + offsetX,
      y: (flipY ? -point.y : point.y) * scale + offsetY,
    };
  }

  /** @type {string[]} */
  const out = [];
  for (const contour of contours) {
    contourToPath(contour, transform, out, precision);
  }
  return out.join('');
}

/**
 * @param {Contour} points
 * @param {(point:Point)=>{x:number,y:number}} transform
 * @param {string[]} out
 * @param {number} precision
 */
function contourToPath(points, transform, out, precision) {
  const count = points.length;
  if (count === 0) return;
  const first = points[0];
  const last = points[count - 1];

  /** @type {Point} */
  let start;
  let index;
  let limit;
  if (first.onCurve) {
    start = first;
    index = 1;
    limit = count;
  } else if (last.onCurve) {
    start = last;
    index = 0;
    limit = count - 1;
  } else {
    start = midpoint(first, last);
    index = 0;
    limit = count;
  }

  const origin = transform(start);
  out.push(`M${formatNumber(origin.x, precision)} ${formatNumber(origin.y, precision)}`);

  while (index < limit) {
    const point = points[index];
    if (point.onCurve) {
      const target = transform(point);
      out.push(`L${formatNumber(target.x, precision)} ${formatNumber(target.y, precision)}`);
      index++;
      continue;
    }
    const next = points[(index + 1) % count];
    if (next.onCurve) {
      const control = transform(point);
      const target = transform(next);
      out.push(`Q${formatNumber(control.x, precision)} ${formatNumber(control.y, precision)} ` +
        `${formatNumber(target.x, precision)} ${formatNumber(target.y, precision)}`);
      index += 2;
    } else {
      const control = transform(point);
      const target = transform(midpoint(point, next));
      out.push(`Q${formatNumber(control.x, precision)} ${formatNumber(control.y, precision)} ` +
        `${formatNumber(target.x, precision)} ${formatNumber(target.y, precision)}`);
      index++;
    }
  }
  out.push('Z');
}

/** @param {Point} a @param {Point} b @returns {Point} */
function midpoint(a, b) {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, onCurve: true };
}

/**
 * @param {number} value
 * @param {number} precision
 */
function formatNumber(value, precision) {
  let text = value.toFixed(Math.max(0, Math.min(10, precision)));
  if (text.includes('.')) text = text.replace(/0+$/, '').replace(/\.$/, '');
  return text === '-0' ? '0' : text;
}
