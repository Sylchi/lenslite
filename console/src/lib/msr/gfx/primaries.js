/**
 * RGB primaries, white points and chromatic adaptation.
 *
 * `color.js` works in one space: encoded sRGB with a D65 white. Real colour
 * management needs more than that. Display-P3 and BT.2020 have wider primaries,
 * Adobe RGB and ProPhoto use different white points, and a conversion between
 * any two of them is "linearise, go to XYZ, adapt the white, come back".
 *
 * This module owns that arithmetic:
 *
 * - the curated `RGB_SPACES` and `WHITE_POINTS` tables;
 * - `xyToXyz`/`xyzToXy` for chromaticity;
 * - `rgbToXyzMatrix`/`xyzToRgbMatrix` built from the primaries rather than
 *   copied as opaque constants (the published matrices are the test anchors);
 * - `chromaticAdaptationMatrix` with Bradford, von Kries and XYZ scaling;
 * - `convertRgbSpace` for linear RGB in, linear RGB out.
 *
 * It does not parse ICC profiles (`icc.js` does), encode transfer functions
 * (`color.js`/`transfer.js` do), or clamp out-of-gamut results. Negative
 * components after a conversion are meaningful: they say the source colour
 * does not exist in the target gamut.
 */

import { GfxFormatError, GfxRangeError } from '../errors.js';
import { finite } from './validate.js';

/** CIE 1931 xy chromaticities of common white points. */
export const WHITE_POINTS = {
  a: { x: 0.44757, y: 0.40745 },
  b: { x: 0.34842, y: 0.35161 },
  c: { x: 0.31006, y: 0.31616 },
  d50: { x: 0.3457, y: 0.3585 },
  d55: { x: 0.33242, y: 0.34743 },
  d60: { x: 0.32168, y: 0.33767 },
  d65: { x: 0.3127, y: 0.329 },
  d75: { x: 0.29902, y: 0.31485 },
  e: { x: 1 / 3, y: 1 / 3 },
  dci: { x: 0.314, y: 0.351 },
};

/** Hours of colour space definitions. */
export const RGB_SPACES = {
  srgb: {
    id: 'srgb',
    name: 'sRGB',
    primaries: {
      r: { x: 0.64, y: 0.33 },
      g: { x: 0.3, y: 0.6 },
      b: { x: 0.15, y: 0.06 },
    },
    white: 'd65',
  },
  'display-p3': {
    id: 'display-p3',
    name: 'Display P3',
    primaries: {
      r: { x: 0.68, y: 0.32 },
      g: { x: 0.265, y: 0.69 },
      b: { x: 0.15, y: 0.06 },
    },
    white: 'd65',
  },
  'dci-p3': {
    id: 'dci-p3',
    name: 'DCI-P3',
    primaries: {
      r: { x: 0.68, y: 0.32 },
      g: { x: 0.265, y: 0.69 },
      b: { x: 0.15, y: 0.06 },
    },
    white: 'dci',
  },
  bt2020: {
    id: 'bt2020',
    name: 'ITU-R BT.2020',
    primaries: {
      r: { x: 0.708, y: 0.292 },
      g: { x: 0.17, y: 0.797 },
      b: { x: 0.131, y: 0.046 },
    },
    white: 'd65',
  },
  'adobe-rgb': {
    id: 'adobe-rgb',
    name: 'Adobe RGB (1998)',
    primaries: {
      r: { x: 0.64, y: 0.33 },
      g: { x: 0.21, y: 0.71 },
      b: { x: 0.15, y: 0.06 },
    },
    white: 'd65',
  },
  prophoto: {
    id: 'prophoto',
    name: 'ProPhoto RGB',
    primaries: {
      r: { x: 0.7347, y: 0.2653 },
      g: { x: 0.1596, y: 0.8404 },
      b: { x: 0.0366, y: 0.0001 },
    },
    white: 'd50',
  },
  'aces-ap1': {
    id: 'aces-ap1',
    name: 'ACES AP1',
    primaries: {
      r: { x: 0.713, y: 0.293 },
      g: { x: 0.165, y: 0.83 },
      b: { x: 0.128, y: 0.044 },
    },
    white: 'd60',
  },
};

/** Short aliases accepted wherever a space id is expected. */
const SPACE_ALIASES = {
  rec709: 'srgb',
  'rec.709': 'srgb',
  'bt.709': 'srgb',
  bt709: 'srgb',
  p3: 'display-p3',
  'displayp3': 'display-p3',
  rec2020: 'bt2020',
  'rec.2020': 'bt2020',
  'bt.2020': 'bt2020',
  adobe: 'adobe-rgb',
  'adobe-rgb-1998': 'adobe-rgb',
  aces: 'aces-ap1',
  'aces-cg': 'aces-ap1',
};

/** @typedef {{x: number, y: number}} Chromaticity */
/** @typedef {{x: number, y: number, z: number}} Xyz */

/**
 * CIE xy chromaticity plus luminance to XYZ.
 * @param {Chromaticity} xy
 * @param {number} [Y]
 * @returns {Xyz}
 */
export function xyToXyz(xy, Y = 1) {
  const luminance = finite(Y, 'Y');
  if (luminance < 0) {
    throw new GfxRangeError('Y must not be negative', { field: 'Y', value: Y });
  }
  const point = chromaticity(xy);
  if (point.y === 0) {
    throw new GfxRangeError('xy chromaticity needs a non-zero y', { field: 'y', value: point.y });
  }
  return {
    x: (point.x / point.y) * luminance,
    y: luminance,
    z: ((1 - point.x - point.y) / point.y) * luminance,
  };
}

/**
 * XYZ to CIE xy chromaticity. Y is normalised away.
 * @param {Xyz} xyz
 * @returns {Chromaticity}
 */
export function xyzToXy(xyz) {
  const value = xyzValue(xyz);
  const sum = value.x + value.y + value.z;
  if (sum === 0) {
    throw new GfxRangeError('XYZ has no chromaticity when X + Y + Z is zero', {
      field: 'xyz',
      value,
    });
  }
  return { x: value.x / sum, y: value.y / sum };
}

/**
 * Resolve a space id, alias or definition object.
 * @param {string|object} space
 * @returns {typeof RGB_SPACES.srgb}
 */
export function resolveRgbSpace(space) {
  if (typeof space === 'string') {
    const key = space.trim().toLowerCase();
    const id = SPACE_ALIASES[key] ?? key;
    const found = RGB_SPACES[id];
    if (!found) {
      throw new GfxFormatError(`unknown RGB space "${space}"`, { field: 'space', value: space });
    }
    return found;
  }
  if (!space || typeof space !== 'object' || !space.primaries) {
    throw new GfxFormatError('space must be a known id or a {primaries, white} object', {
      field: 'space',
      value: space,
    });
  }
  for (const channel of ['r', 'g', 'b']) {
    chromaticity(space.primaries[channel], `space.primaries.${channel}`);
  }
  whiteXyz(space.white);
  return space;
}

/**
 * Linear RGB to XYZ for a space, as a row-major 3×3 matrix.
 *
 * Built from the primaries: the columns are the primary XYZ vectors scaled so
 * the three sum to the white point. That reproduces the published sRGB,
 * Display-P3 and BT.2020 matrices without copying them.
 *
 * @param {string|object} space
 * @returns {number[]} nine values, row-major
 */
export function rgbToXyzMatrix(space) {
  const definition = resolveRgbSpace(space);
  const red = xyToXyz(definition.primaries.r);
  const green = xyToXyz(definition.primaries.g);
  const blue = xyToXyz(definition.primaries.b);
  const columns = [
    [red.x, green.x, blue.x],
    [red.y, green.y, blue.y],
    [red.z, green.z, blue.z],
  ];
  const matrix = columns.flat();
  const white = whiteXyz(definition.white);
  const scale = multiplyMatrixVector(invertMatrix3(matrix), [white.x, white.y, white.z]);
  return [
    columns[0][0] * scale[0], columns[0][1] * scale[1], columns[0][2] * scale[2],
    columns[1][0] * scale[0], columns[1][1] * scale[1], columns[1][2] * scale[2],
    columns[2][0] * scale[0], columns[2][1] * scale[1], columns[2][2] * scale[2],
  ];
}

/**
 * Inverse of `rgbToXyzMatrix`.
 * @param {string|object} space
 * @returns {number[]} nine values, row-major
 */
export function xyzToRgbMatrix(space) {
  return invertMatrix3(rgbToXyzMatrix(space));
}

/**
 * Convert linear RGB between spaces, adapting the white point.
 * @param {{r: number, g: number, b: number}} rgb
 * @param {string|object} from
 * @param {string|object} to
 * @param {{adapt?: boolean, method?: 'bradford'|'von-kries'|'xyz'}} [options]
 * @returns {{r: number, g: number, b: number}}
 */
export function convertRgbSpace(rgb, from, to, options = {}) {
  const source = rgbValue(rgb);
  const fromSpace = resolveRgbSpace(from);
  const toSpace = resolveRgbSpace(to);
  const xyz = linearRgbToXyz(source, fromSpace);
  const target = options.adapt === false
    ? xyz
    : adaptXyz(xyz, fromSpace.white, toSpace.white, options.method);
  return xyzToLinearRgb(target, toSpace);
}

/**
 * Linear RGB to XYZ.
 * @param {{r: number, g: number, b: number}} rgb
 * @param {string|object} space
 * @returns {Xyz}
 */
export function linearRgbToXyz(rgb, space) {
  const value = rgbValue(rgb);
  const matrix = rgbToXyzMatrix(space);
  const [x, y, z] = multiplyMatrixVector(matrix, [value.r, value.g, value.b]);
  return { x, y, z };
}

/**
 * XYZ to linear RGB. Out-of-gamut colours produce negative components.
 * @param {Xyz} xyz
 * @param {string|object} space
 * @returns {{r: number, g: number, b: number}}
 */
export function xyzToLinearRgb(xyz, space) {
  const value = xyzValue(xyz);
  const matrix = xyzToRgbMatrix(space);
  const [r, g, b] = multiplyMatrixVector(matrix, [value.x, value.y, value.z]);
  return { r, g, b };
}

/**
 * Bradford cone response matrix, the usual chromatic adaptation choice.
 */
const CONE_MATRICES = {
  bradford: [
    0.8951, 0.2664, -0.1614,
    -0.7502, 1.7135, 0.0367,
    0.0389, -0.0685, 1.0296,
  ],
  'von-kries': [
    0.40024, 0.7076, -0.08081,
    -0.2263, 1.16532, 0.0457,
    0, 0, 0.91822,
  ],
  xyz: [1, 0, 0, 0, 1, 0, 0, 0, 1],
};

/**
 * Chromatic adaptation matrix from one white point to another.
 *
 * `M = A⁻¹ · diag(A·W_dst / A·W_src) · A`, with `A` the cone response matrix.
 * Bradford is the default because it matches the ICC/PCS convention; `xyz`
 * scaling keeps the diagonal form and is cheaper but shifts more.
 *
 * @param {string|Chromaticity|number[]} from
 * @param {string|Chromaticity|number[]} to
 * @param {'bradford'|'von-kries'|'xyz'} [method]
 * @returns {number[]} nine values, row-major
 */
export function chromaticAdaptationMatrix(from, to, method = 'bradford') {
  const cone = CONE_MATRICES[method];
  if (!cone) {
    throw new GfxFormatError(`unknown adaptation method "${method}"`, {
      field: 'method',
      value: method,
    });
  }
  const source = whiteXyz(from);
  const target = whiteXyz(to);
  const sourceCone = multiplyMatrixVector(cone, [source.x, source.y, source.z]);
  const targetCone = multiplyMatrixVector(cone, [target.x, target.y, target.z]);
  if (sourceCone.some((value) => value === 0)) {
    throw new GfxRangeError('source white point is degenerate', { field: 'from', value: from });
  }
  const scale = [
    targetCone[0] / sourceCone[0], 0, 0,
    0, targetCone[1] / sourceCone[1], 0,
    0, 0, targetCone[2] / sourceCone[2],
  ];
  return multiplyMatrices3(invertMatrix3(cone), multiplyMatrices3(scale, cone));
}

/**
 * Adapt an XYZ colour from one white point to another.
 * @param {Xyz} xyz
 * @param {string|Chromaticity|number[]} from
 * @param {string|Chromaticity|number[]} to
 * @param {'bradford'|'von-kries'|'xyz'} [method]
 * @returns {Xyz}
 */
export function adaptXyz(xyz, from, to, method = 'bradford') {
  const value = xyzValue(xyz);
  const [x, y, z] = multiplyMatrixVector(chromaticAdaptationMatrix(from, to, method), [
    value.x, value.y, value.z,
  ]);
  return { x, y, z };
}

/**
 * Resolve a white-point name, chromaticity or XYZ triple.
 * @param {string|Chromaticity|number[]} white
 * @returns {Xyz}
 */
function whiteXyz(white) {
  if (typeof white === 'string') {
    const key = white.trim().toLowerCase();
    const found = WHITE_POINTS[key];
    if (!found) {
      throw new GfxFormatError(`unknown white point "${white}"`, { field: 'white', value: white });
    }
    return xyToXyz(found);
  }
  if (Array.isArray(white)) {
    if (white.length !== 3) {
      throw new GfxFormatError('white XYZ must have three components', {
        field: 'white',
        value: white,
      });
    }
    return xyzValue({ x: white[0], y: white[1], z: white[2] });
  }
  return xyToXyz(white);
}

/** @param {unknown} value @param {string} [field] @returns {Chromaticity} */
function chromaticity(value, field = 'xy') {
  if (!value || typeof value !== 'object') {
    throw new GfxFormatError(`${field} must be an {x, y} chromaticity`, { field, value });
  }
  const x = finite(value.x, `${field}.x`);
  const y = finite(value.y, `${field}.y`);
  if (x < 0 || y < 0) {
    throw new GfxRangeError(`${field} must be a valid chromaticity`, { field, value });
  }
  return { x, y };
}

/** @param {unknown} value @param {string} [field] @returns {Xyz} */
function xyzValue(value, field = 'xyz') {
  if (!value || typeof value !== 'object') {
    throw new GfxFormatError(`${field} must be an {x, y, z} triple`, { field, value });
  }
  return {
    x: finite(value.x, `${field}.x`),
    y: finite(value.y, `${field}.y`),
    z: finite(value.z, `${field}.z`),
  };
}

/** @param {unknown} value @param {string} [field] @returns {{r: number, g: number, b: number}} */
function rgbValue(value, field = 'rgb') {
  if (Array.isArray(value)) {
    if (value.length !== 3) {
      throw new GfxFormatError(`${field} must have three components`, { field, value });
    }
    return {
      r: finite(value[0], `${field}[0]`),
      g: finite(value[1], `${field}[1]`),
      b: finite(value[2], `${field}[2]`),
    };
  }
  if (!value || typeof value !== 'object') {
    throw new GfxFormatError(`${field} must be an {r, g, b} triple`, { field, value });
  }
  return {
    r: finite(value.r, `${field}.r`),
    g: finite(value.g, `${field}.g`),
    b: finite(value.b, `${field}.b`),
  };
}

/** @param {number[]} matrix @param {number[]} vector @returns {number[]} */
function multiplyMatrixVector(matrix, vector) {
  return [
    matrix[0] * vector[0] + matrix[1] * vector[1] + matrix[2] * vector[2],
    matrix[3] * vector[0] + matrix[4] * vector[1] + matrix[5] * vector[2],
    matrix[6] * vector[0] + matrix[7] * vector[1] + matrix[8] * vector[2],
  ];
}

/** @param {number[]} left @param {number[]} right @returns {number[]} */
function multiplyMatrices3(left, right) {
  const result = new Array(9).fill(0);
  for (let row = 0; row < 3; row += 1) {
    for (let column = 0; column < 3; column += 1) {
      for (let k = 0; k < 3; k += 1) {
        result[row * 3 + column] += left[row * 3 + k] * right[k * 3 + column];
      }
    }
  }
  return result;
}

/** @param {number[]} matrix @returns {number[]} */
function invertMatrix3(matrix) {
  if (!Array.isArray(matrix) || matrix.length !== 9) {
    throw new GfxFormatError('matrix must have nine components', {
      field: 'matrix',
      value: matrix,
    });
  }
  const [a, b, c, d, e, f, g, h, i] = matrix.map((value, index) => finite(value, `matrix[${index}]`));
  const determinant = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  if (Math.abs(determinant) < 1e-12) {
    throw new GfxRangeError('matrix is singular', { field: 'determinant', value: determinant });
  }
  const scale = 1 / determinant;
  return [
    (e * i - f * h) * scale, (c * h - b * i) * scale, (b * f - c * e) * scale,
    (f * g - d * i) * scale, (a * i - c * g) * scale, (c * d - a * f) * scale,
    (d * h - e * g) * scale, (b * g - a * h) * scale, (a * e - b * d) * scale,
  ];
}
