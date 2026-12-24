/**
 * Argument guards for the 2D graphics math.
 *
 * Kept private to `lib/gfx/`: public errors are `GfxFormatError` and
 * `GfxRangeError`.
 */

import { GfxFormatError, GfxRangeError } from '../errors.js';

/**
 * @param {unknown} value
 * @param {string} field
 * @returns {number}
 */
export function finite(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new GfxFormatError(`${field} must be a finite number`, { field, value });
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {string} field
 * @returns {number}
 */
export function positive(value, field) {
  finite(value, field);
  if (value <= 0) {
    throw new GfxRangeError(`${field} must be greater than zero`, { field, value });
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @param {string} field
 * @returns {number}
 */
export function inRange(value, min, max, field) {
  finite(value, field);
  if (value < min || value > max) {
    throw new GfxRangeError(`${field} must be between ${min} and ${max}`, { field, value });
  }
  return value;
}

/**
 * Require an `{x, y}` point.
 * @param {{x?: unknown, y?: unknown}} value
 * @param {string} [field]
 * @returns {{x: number, y: number}}
 */
export function point(value, field = 'point') {
  if (!value || typeof value !== 'object') {
    throw new GfxFormatError(`${field} must be an {x, y} point`, { field, value });
  }
  return { x: finite(value.x, `${field}.x`), y: finite(value.y, `${field}.y`) };
}

/**
 * Require a non-empty array of points.
 * @param {Array<{x: number, y: number}>} value
 * @param {string} [field]
 * @param {number} [minimum]
 * @returns {Array<{x: number, y: number}>}
 */
export function points(value, field = 'points', minimum = 2) {
  if (!Array.isArray(value) || value.length < minimum) {
    throw new GfxFormatError(`${field} must be an array of at least ${minimum} points`, {
      field,
      value,
    });
  }
  return value.map((entry, index) => point(entry, `${field}[${index}]`));
}

/**
 * Require a positive integer.
 * @param {unknown} value
 * @param {string} field
 * @returns {number}
 */
export function integer(value, field) {
  finite(value, field);
  if (!Number.isInteger(value)) {
    throw new GfxFormatError(`${field} must be an integer`, { field, value });
  }
  return value;
}

/**
 * Normalise an `{r, g, b}` triple or a three-element array to components in
 * `[0, 1]`.
 * @param {unknown} value
 * @returns {{r: number, g: number, b: number}}
 */
export function rgbValue(value) {
  if (Array.isArray(value)) {
    if (value.length !== 3) {
      throw new GfxFormatError('rgb must have three components', { field: 'rgb', value });
    }
    return {
      r: inRange(value[0], 0, 1, 'rgb[0]'),
      g: inRange(value[1], 0, 1, 'rgb[1]'),
      b: inRange(value[2], 0, 1, 'rgb[2]'),
    };
  }
  if (!value || typeof value !== 'object') {
    throw new GfxFormatError('rgb must be an {r, g, b} triple', { field: 'rgb', value });
  }
  return {
    r: inRange(value.r, 0, 1, 'rgb.r'),
    g: inRange(value.g, 0, 1, 'rgb.g'),
    b: inRange(value.b, 0, 1, 'rgb.b'),
  };
}
