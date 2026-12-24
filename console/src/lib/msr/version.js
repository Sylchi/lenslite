/**
 * Single source of the tool version.
 *
 * The literal is duplicated only in `package.json`; `test/unit.test.ms`
 * asserts the two stay in sync. Keeping this module free of I/O lets the
 * portable/browser graph import it.
 */

/** Semantic version of the msr tool, e.g. `0.1.0`. @type {string} */
export const VERSION = '0.1.0';
