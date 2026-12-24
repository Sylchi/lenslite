/**
 * Portable test harness for `test/*.test.ms`.
 *
 * Test files import `test`/`describe`/`it` from here instead of `node:test`.
 * The registry below is driven by `test/run.mjs` (or an embedder calling
 * {@link createHarness}). Runner selection is not inferred from the
 * environment: the portable harness is the only runner, which is why the
 * checked-in `bin/msr` can execute the whole suite.
 */

import { write } from './env.js';

const SKIP = Symbol('msr.test.skip');

/** @typedef {{name: string, fn: (t: {skip: (reason?: string) => never}) => unknown,
 *             options?: {skip?: boolean|string, todo?: boolean|string}}} TestCase */
/** @typedef {{tests: number, pass: number, fail: number, skipped: number,
 *             failures: {name: string, error: unknown}[]}} TestResult */

/** @returns {never} */
function skip(reason) {
  const err = new Error(reason || 'skipped');
  err[SKIP] = true;
  throw err;
}

/**
 * Create an isolated harness with its own registry. `test.js` uses one for the
 * module exports; tests and embedders can create more.
 *
 * @param {{out?: (line: string) => void}} [defaults]
 * @returns {{test: (name: string, fn: TestCase['fn']) => void,
 *            describe: (name: string, fn: () => void) => void,
 *            it: (name: string, fn: TestCase['fn']) => void,
 *            run: (options?: {out?: (line: string) => void}) => Promise<TestResult>}}
 */
export function createHarness(defaults = {}) {
  /** @type {TestCase[]} */
  const registry = [];
  let prefix = '';

  /** @param {string} name @param {object|TestCase['fn']} optionsOrFn @param {TestCase['fn']} [maybeFn] */
  function test(name, optionsOrFn, maybeFn) {
    const fn = typeof optionsOrFn === 'function' ? optionsOrFn : maybeFn;
    const options = typeof optionsOrFn === 'function' ? {} : (optionsOrFn || {});
    registry.push({ name: `${prefix}${name}`, fn, options });
  }

  /** @param {string} name @param {object|TestCase['fn']} optionsOrFn @param {TestCase['fn']} [maybeFn] */
  function it(name, optionsOrFn, maybeFn) {
    test(name, optionsOrFn, maybeFn);
  }

  /** @param {string} name @param {() => void} fn */
  function describe(name, fn) {
    const previous = prefix;
    prefix = `${previous}${name} > `;
    try {
      fn();
    } finally {
      prefix = previous;
    }
  }

  /** @param {{out?: (line: string) => void}} [options] @returns {Promise<TestResult>} */
  async function run(options = {}) {
    const out = options.out || defaults.out || ((line) => write(`${line}\n`, 'stdout'));
    let pass = 0;
    let fail = 0;
    let skipped = 0;
    /** @type {{name: string, error: unknown}[]} */
    const failures = [];

    for (const tc of registry) {
      const started = Date.now();
      if (tc.options && tc.options.skip) {
        skipped++;
        const reason = typeof tc.options.skip === 'string' ? tc.options.skip : 'skipped';
        out(`﹣ ${tc.name} # ${reason}`);
        continue;
      }
      try {
        if (typeof tc.fn !== 'function') {
          throw new TypeError('test body is not a function');
        }
        const result = tc.fn({ skip });
        if (result && typeof result.then === 'function') await result;
        pass++;
        out(`✔ ${tc.name} (${Date.now() - started}ms)`);
      } catch (err) {
        if (err && err[SKIP]) {
          skipped++;
          out(`﹣ ${tc.name} # ${err.message}`);
        } else {
          fail++;
          failures.push({ name: tc.name, error: err });
          out(`✖ ${tc.name} (${Date.now() - started}ms)`);
        }
      }
    }

    out(`\nℹ tests ${registry.length}`);
    out(`ℹ pass ${pass}`);
    out(`ℹ fail ${fail}`);
    out(`ℹ skipped ${skipped}`);
    for (const failure of failures) {
      const err = failure.error;
      // Some embedders (qnode 0.1.0) omit the message line from `stack`, so
      // print it explicitly: the assertion detail is the useful part.
      const name = err && err.name ? err.name : 'Error';
      const message = err && err.message ? err.message : String(err);
      out(`\n✖ ${failure.name}\n${name}: ${message}`);
      if (err && err.stack) out(String(err.stack));
    }
    return { tests: registry.length, pass, fail, skipped, failures };
  }

  return { test, describe, it, run };
}

const portable = createHarness();

/**
 * Run every test registered through this module's `test`/`it`. Under a CommonJS runtime's
 * runner this is a no-op wrapper around an empty registry.
 * @param {{out?: (line: string) => void}} [options]
 * @returns {Promise<TestResult>}
 */
export const run = portable.run;

export default portable.test;
export const describe = portable.describe;
export const it = portable.it;
