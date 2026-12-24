/**
 * Argument validation shared by the signal-math modules.
 *
 * Not re-exported from `index.js`: callers should see the computation errors,
 * not the internal guards.
 */

import { PhyFormatError, PhyRangeError } from '../errors.js';

/**
 * Require a finite number.
 * @param {unknown} value
 * @param {string} field
 * @returns {number}
 */
export function finite(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new PhyFormatError(`${field} must be a finite number`, { field, value });
  }
  return value;
}

/**
 * Require a finite number strictly greater than zero.
 * @param {unknown} value
 * @param {string} field
 * @returns {number}
 */
export function positive(value, field) {
  finite(value, field);
  if (value <= 0) {
    throw new PhyRangeError(`${field} must be greater than zero`, { field, value });
  }
  return value;
}

/**
 * Require a finite number greater than or equal to zero.
 * @param {unknown} value
 * @param {string} field
 * @returns {number}
 */
export function nonNegative(value, field) {
  finite(value, field);
  if (value < 0) {
    throw new PhyRangeError(`${field} must not be negative`, { field, value });
  }
  return value;
}

/**
 * Require an integer.
 * @param {unknown} value
 * @param {string} field
 * @returns {number}
 */
export function integer(value, field) {
  finite(value, field);
  if (!Number.isInteger(value)) {
    throw new PhyFormatError(`${field} must be an integer`, { field, value });
  }
  return value;
}

/**
 * Require an integer in an inclusive range.
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @param {string} field
 * @returns {number}
 */
export function integerInRange(value, min, max, field) {
  integer(value, field);
  if (value < min || value > max) {
    throw new PhyRangeError(`${field} must be between ${min} and ${max}`, { field, value });
  }
  return value;
}

/**
 * Require a number in an inclusive range.
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @param {string} field
 * @returns {number}
 */
export function inRange(value, min, max, field) {
  finite(value, field);
  if (value < min || value > max) {
    throw new PhyRangeError(`${field} must be between ${min} and ${max}`, { field, value });
  }
  return value;
}

/**
 * A non-empty array.
 * @template T
 * @param {T[]} value
 * @param {string} field
 * @returns {T[]}
 */
export function nonEmptyArray(value, field) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new PhyFormatError(`${field} must be a non-empty array`, { field, value });
  }
  return value;
}
