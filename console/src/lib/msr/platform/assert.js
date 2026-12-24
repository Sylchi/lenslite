/**
 * Portable strict assertion library for the test suite.
 *
 * `test/*.test.ms` used to import `node:assert/strict`; this module implements
 * the surface the suite actually calls so the tests run on any ESM runtime.
 * Semantics follow Node's strict mode: `equal`/`notEqual` use `Object.is`,
 * `deepEqual` is a deep strict comparison, and `throws`/`rejects` accept a
 * constructor, a `RegExp`, an error-shape object or a validation function.
 */

/** @typedef {{actual?: unknown, expected?: unknown, operator?: string}} AssertOptions */

export class AssertionError extends Error {
  /** @param {string} message @param {AssertOptions} [options] */
  constructor(message, options = {}) {
    super(message);
    this.name = 'AssertionError';
    this.code = 'ERR_ASSERTION';
    this.operator = options.operator || 'fail';
    if ('actual' in options) this.actual = options.actual;
    if ('expected' in options) this.expected = options.expected;
  }
}

/**
 * Compact value rendering for assertion messages. Deliberately not a full
 * `util.inspect`: it only has to be readable and never throw.
 * @param {unknown} value
 * @returns {string}
 */
function inspect(value) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'symbol') return String(value);
  if (typeof value === 'function') return `[Function: ${value.name || 'anonymous'}]`;
  if (typeof value !== 'object') return String(value);
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  if (value instanceof Date) return `Date(${value.toISOString()})`;
  if (value instanceof RegExp) return String(value);
  if (value instanceof Map) return `Map(${value.size})`;
  if (value instanceof Set) return `Set(${value.size})`;
  if (value instanceof ArrayBuffer) return `ArrayBuffer(${value.byteLength})`;
  if (ArrayBuffer.isView(value)) {
    if (value instanceof DataView) return `DataView(${value.byteLength})`;
    const shown = Array.from(value).slice(0, 16);
    const more = value.length > shown.length ? ', ...' : '';
    return `${value.constructor.name}(${value.length}) [${shown.join(', ')}${more}]`;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

/** @param {unknown} value @returns {boolean} */
function isObject(value) {
  return value !== null && typeof value === 'object';
}

/** @param {object} value @returns {string} */
function tagOf(value) {
  return Object.prototype.toString.call(value);
}

/** Enumerable own keys, including symbols, in a stable order. @param {object} value */
function ownKeys(value) {
  return Reflect.ownKeys(value)
    .filter((key) => Object.prototype.propertyIsEnumerable.call(value, key));
}

/** True for an array index key (so extra array properties can be told apart). */
function isExtraKey(key) {
  return typeof key !== 'string' || !/^(?:0|[1-9]\d*)$/.test(key);
}

/**
 * Deep strict comparison: same prototype, same type tag, same own enumerable
 * properties, with order-insensitive `Map`/`Set` matching and byte-wise typed
 * array comparison. Cycles are assumed equal once a pair is under comparison.
 *
 * @param {unknown} actual @param {unknown} expected
 * @param {Map<object, Set<object>>} [seen]
 * @returns {boolean}
 */
function deepEqual(actual, expected, seen = new Map()) {
  if (Object.is(actual, expected)) return true;
  if (!isObject(actual) || !isObject(expected)) return false;
  if (tagOf(actual) !== tagOf(expected)) return false;
  if (Object.getPrototypeOf(actual) !== Object.getPrototypeOf(expected)) return false;

  let partners = seen.get(actual);
  if (partners) {
    if (partners.has(expected)) return true;
  } else {
    partners = new Set();
    seen.set(actual, partners);
  }
  partners.add(expected);

  if (actual instanceof Date) return Object.is(actual.getTime(), expected.getTime());
  if (actual instanceof RegExp) {
    return actual.source === expected.source &&
      actual.flags === expected.flags &&
      actual.lastIndex === expected.lastIndex;
  }
  if (actual instanceof Error) {
    if (actual.name !== expected.name || actual.message !== expected.message) return false;
  }

  if (actual instanceof Map) {
    if (actual.size !== expected.size) return false;
    const used = new Set();
    for (const [key, value] of actual) {
      let found = false;
      for (const [otherKey, otherValue] of expected) {
        if (used.has(otherKey)) continue;
        if (deepEqual(key, otherKey, seen) && deepEqual(value, otherValue, seen)) {
          used.add(otherKey);
          found = true;
          break;
        }
      }
      if (!found) return false;
    }
    return true;
  }

  if (actual instanceof Set) {
    if (actual.size !== expected.size) return false;
    const used = new Set();
    for (const value of actual) {
      let found = false;
      for (const other of expected) {
        if (used.has(other)) continue;
        if (deepEqual(value, other, seen)) {
          used.add(other);
          found = true;
          break;
        }
      }
      if (!found) return false;
    }
    return true;
  }

  if (actual instanceof ArrayBuffer) {
    if (actual.byteLength !== expected.byteLength) return false;
    const a = new Uint8Array(actual);
    const b = new Uint8Array(expected);
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  if (ArrayBuffer.isView(actual)) {
    if (actual.byteLength !== expected.byteLength) return false;
    if (actual instanceof DataView) {
      const a = new Uint8Array(actual.buffer, actual.byteOffset, actual.byteLength);
      const b = new Uint8Array(expected.buffer, expected.byteOffset, expected.byteLength);
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
      return true;
    }
    if (actual.length !== expected.length) return false;
    for (let i = 0; i < actual.length; i++) {
      if (!Object.is(actual[i], expected[i])) return false;
    }
    return true;
  }

  if (Array.isArray(actual)) {
    if (actual.length !== expected.length) return false;
    for (let i = 0; i < actual.length; i++) {
      if (!deepEqual(actual[i], expected[i], seen)) return false;
    }
    // Arrays can carry extra own properties; compare those separately so the
    // common path stays linear instead of scanning the index list per element.
    const aExtra = ownKeys(actual).filter(isExtraKey);
    const bExtra = ownKeys(expected).filter(isExtraKey);
    if (aExtra.length !== bExtra.length) return false;
    const bExtraSet = new Set(bExtra);
    for (const key of aExtra) {
      if (!bExtraSet.has(key)) return false;
      if (!deepEqual(actual[key], expected[key], seen)) return false;
    }
    return true;
  }

  const aKeys = ownKeys(actual);
  const bKeys = ownKeys(expected);
  if (aKeys.length !== bKeys.length) return false;
  const bKeySet = new Set(bKeys);
  for (const key of aKeys) {
    if (!bKeySet.has(key)) return false;
    if (!deepEqual(actual[key], expected[key], seen)) return false;
  }
  return true;
}

/**
 * True when a thrown value satisfies the expected matcher.
 * @param {unknown} thrown @param {unknown} expected
 * @returns {boolean}
 */
function matchesError(thrown, expected) {
  if (expected === undefined) return true;
  if (expected instanceof RegExp) return expected.test(String(thrown));
  if (typeof expected === 'function') {
    if (expected.prototype !== undefined && thrown instanceof expected) return true;
    if (Error.isPrototypeOf(expected)) return false;
    return expected.call({}, thrown) === true;
  }
  if (expected instanceof Error) {
    if (!(thrown instanceof Error)) return false;
    if (expected.name && thrown.name !== expected.name) return false;
    if (expected.message && String(thrown.message) !== expected.message) return false;
    return true;
  }
  if (expected && typeof expected === 'object') {
    for (const key of Object.keys(expected)) {
      const want = expected[key];
      const got = thrown ? thrown[key] : undefined;
      if (want instanceof RegExp) {
        if (!want.test(String(got))) return false;
      } else if (!Object.is(got, want)) {
        return false;
      }
    }
    return true;
  }
  return true;
}

/** @param {unknown} value @param {string} [message] */
function ok(value, message) {
  if (!value) {
    throw new AssertionError(
      message || `The expression evaluated to a falsy value: ${inspect(value)}`,
      { operator: '==', actual: value, expected: true });
  }
}

/** @param {unknown} actual @param {unknown} expected @param {string} [message] */
function equal(actual, expected, message) {
  if (!Object.is(actual, expected)) {
    throw new AssertionError(
      message || `Expected values to be strictly equal:\n\n${inspect(actual)} !== ${inspect(expected)}`,
      { operator: 'strictEqual', actual, expected });
  }
}

/** @param {unknown} actual @param {unknown} expected @param {string} [message] */
function notEqual(actual, expected, message) {
  if (Object.is(actual, expected)) {
    throw new AssertionError(
      message || `Expected values to be strictly not equal:\n\n${inspect(actual)} === ${inspect(expected)}`,
      { operator: 'notStrictEqual', actual, expected });
  }
}

/** @param {unknown} actual @param {unknown} expected @param {string} [message] */
function deepEqualAssert(actual, expected, message) {
  if (!deepEqual(actual, expected)) {
    throw new AssertionError(
      message || `Expected values to be deeply equal:\n\n${inspect(actual)}\n\n!==\n\n${inspect(expected)}`,
      { operator: 'deepStrictEqual', actual, expected });
  }
}

/** @param {unknown} actual @param {unknown} expected @param {string} [message] */
function notDeepEqual(actual, expected, message) {
  if (deepEqual(actual, expected)) {
    throw new AssertionError(
      message || `Expected values not to be deeply equal:\n\n${inspect(actual)}`,
      { operator: 'notDeepStrictEqual', actual, expected });
  }
}

/**
 * @param {() => unknown} fn @param {unknown} [expected] @param {string} [message]
 * @returns {unknown} the thrown value
 */
function throws(fn, expected, message) {
  let thrown;
  let didThrow = false;
  try {
    fn();
  } catch (err) {
    didThrow = true;
    thrown = err;
  }
  if (!didThrow) {
    throw new AssertionError(message || 'Missing expected exception.', { operator: 'throws' });
  }
  if (!matchesError(thrown, expected)) {
    throw new AssertionError(
      message || `The error did not match the expected pattern:\n\n${inspect(thrown)}`,
      { operator: 'throws', actual: thrown, expected });
  }
  return thrown;
}

/**
 * @param {() => unknown} fn @param {unknown} [expected] @param {string} [message]
 */
function doesNotThrow(fn, expected, message) {
  try {
    fn();
  } catch (err) {
    if (matchesError(err, expected)) {
      throw new AssertionError(
        message || `Got unwanted exception:\n\n${inspect(err)}`,
        { operator: 'doesNotThrow', actual: err, expected });
    }
    throw err;
  }
}

/**
 * @param {Promise<unknown>|(() => Promise<unknown>)} promiseOrFn
 * @param {unknown} [expected] @param {string} [message]
 * @returns {Promise<unknown>} the rejection reason
 */
async function rejects(promiseOrFn, expected, message) {
  let promise = promiseOrFn;
  let thrown;
  let rejected = false;
  if (typeof promiseOrFn === 'function') {
    try {
      promise = promiseOrFn();
    } catch (err) {
      rejected = true;
      thrown = err;
    }
  }
  if (!rejected) {
    try {
      await promise;
    } catch (err) {
      rejected = true;
      thrown = err;
    }
  }
  if (!rejected) {
    throw new AssertionError(message || 'Missing expected rejection.', { operator: 'rejects' });
  }
  if (!matchesError(thrown, expected)) {
    throw new AssertionError(
      message || `The rejection did not match the expected pattern:\n\n${inspect(thrown)}`,
      { operator: 'rejects', actual: thrown, expected });
  }
  return thrown;
}

/** @param {string} value @param {RegExp} regexp @param {string} [message] */
function match(value, regexp, message) {
  if (!regexp.test(String(value))) {
    throw new AssertionError(
      message || `The input did not match the regular expression ${regexp}:\n\n${inspect(value)}`,
      { operator: 'match', actual: value, expected: regexp });
  }
}

/** @param {string} value @param {RegExp} regexp @param {string} [message] */
function doesNotMatch(value, regexp, message) {
  if (regexp.test(String(value))) {
    throw new AssertionError(
      message || `The input matched the regular expression ${regexp}:\n\n${inspect(value)}`,
      { operator: 'doesNotMatch', actual: value, expected: regexp });
  }
}

/** @param {string} [message] */
function fail(message) {
  throw new AssertionError(message || 'Failed', { operator: 'fail' });
}

/**
 * Strict `assert` entry point. Callable like Node's default export, with the
 * operator methods attached.
 */
function assert(value, message) {
  ok(value, message);
}

Object.assign(assert, {
  AssertionError,
  ok,
  equal,
  notEqual,
  deepEqual: deepEqualAssert,
  notDeepEqual,
  strictEqual: equal,
  notStrictEqual: notEqual,
  deepStrictEqual: deepEqualAssert,
  notDeepStrictEqual: notDeepEqual,
  throws,
  doesNotThrow,
  rejects,
  match,
  doesNotMatch,
  fail,
});

export default assert;
