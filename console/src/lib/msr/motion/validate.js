/**
 * Argument guards shared by the motion modules.
 *
 * Not re-exported from `index.js`: callers should see `MotionFormatError` and
 * `MotionRangeError`, which carry the field name and offending value.
 */

import { MotionFormatError, MotionRangeError } from '../errors.js';

/**
 * @param {unknown} value
 * @param {string} field
 * @returns {number}
 */
export function finite(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new MotionFormatError(`${field} must be a finite number`, { field, value });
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
    throw new MotionRangeError(`${field} must be greater than zero`, { field, value });
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {number} [min]
 * @param {number} [max]
 * @param {string} [field]
 * @returns {number}
 */
export function clamp(value, min = 0, max = 1, field = 'value') {
  finite(value, field);
  return value < min ? min : value > max ? max : value;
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
    throw new MotionRangeError(`${field} must be between ${min} and ${max}`, { field, value });
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {string} field
 * @returns {number}
 */
export function integer(value, field) {
  finite(value, field);
  if (!Number.isInteger(value)) {
    throw new MotionFormatError(`${field} must be an integer`, { field, value });
  }
  return value;
}

/**
 * @param {unknown} value
 * @param {string} field
 * @returns {number}
 */
export function nonNegative(value, field) {
  finite(value, field);
  if (value < 0) {
    throw new MotionRangeError(`${field} must not be negative`, { field, value });
  }
  return value;
}

/**
 * @template T
 * @param {T[]} value
 * @param {string} field
 * @returns {T[]}
 */
export function nonEmptyArray(value, field) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new MotionFormatError(`${field} must be a non-empty array`, { field, value });
  }
  return value;
}
