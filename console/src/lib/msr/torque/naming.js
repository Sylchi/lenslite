/**
 * Naming helpers shared by the Torque model and generators.
 *
 * These mirror deps/v8/src/torque/utils.cc exactly, because the generated
 * headers are consumed by V8's C++ code and must use the same identifiers.
 */

/** @param {number} c */
function isUpper(c) {
  return c >= 65 && c <= 90;
}

/** @param {number} c */
function isLower(c) {
  return c >= 97 && c <= 122;
}

/** @param {number} c */
function isDigit(c) {
  return c >= 48 && c <= 57;
}

/**
 * `CapifyStringWithUnderscores`: turn `JSDurationFormatFlags` into
 * `JS_DURATION_FORMAT_FLAGS`.
 *
 * @param {string} camelified
 * @returns {string}
 */
export function capifyStringWithUnderscores(camelified) {
  // Special case: JSAbc yields JS_ABC, not JSABC, for any Abc.
  const jsPosition = camelified.indexOf('JS');
  let result = '';
  let previousWasLowerOrDigit = false;
  for (let index = 0; index < camelified.length; index++) {
    const code = camelified.charCodeAt(index);
    if (
      (previousWasLowerOrDigit && isUpper(code)) ||
      (jsPosition !== -1 && index === jsPosition + 2)
    ) {
      result += '_';
    }
    if (camelified[index] === '.' || camelified[index] === '-') {
      result += '_';
      previousWasLowerOrDigit = false;
      continue;
    }
    result += camelified[index].toUpperCase();
    previousWasLowerOrDigit = isLower(code) || isDigit(code);
  }
  return result;
}

/**
 * `CamelifyString`: turn `kFooBar`/`foo_bar` into `FooBar`.
 * @param {string} underscore
 * @returns {string}
 */
export function camelifyString(underscore) {
  let result = '';
  let wordBeginning = true;
  for (const current of underscore) {
    if (current === '_' || current === '-') {
      wordBeginning = true;
      continue;
    }
    result += wordBeginning ? current.toUpperCase() : current;
    wordBeginning = false;
  }
  return result;
}

/**
 * `SnakeifyString`: turn `JSDurationFormatFlags` into
 * `js_duration_format_flags`.
 * @param {string} camel
 * @returns {string}
 */
export function snakeifyString(camel) {
  let result = '';
  let previousWasLower = false;
  for (const current of camel) {
    if (previousWasLower && isUpper(current.charCodeAt(0))) result += '_';
    result += current.toLowerCase();
    previousWasLower = isLower(current.charCodeAt(0));
  }
  return result;
}

/**
 * `UnderlinifyPath`: turn `src/builtins/array-join.tq` into
 * `SRC_BUILTINS_ARRAY_JOIN_TQ`.
 * @param {string} path
 * @returns {string}
 */
export function underlinifyPath(path) {
  return path.replace(/[-/\\\\.]/g, '_').toUpperCase();
}

/**
 * Include guard used by `IncludeGuardScope`.
 * @param {string} fileName
 * @returns {string}
 */
export function includeGuardForFile(fileName) {
  return `V8_GEN_TORQUE_GENERATED_${capifyStringWithUnderscores(fileName)}_`;
}

/**
 * V8's `SourcePosition` stream operator, used in generated comments.
 * @param {string} file Path relative to the V8 root.
 * @param {number} line One-based line.
 * @param {number} col One-based column.
 * @returns {string}
 */
export function sourcePositionUrl(file, line, col) {
  return (
    'https://source.chromium.org/chromium/chromium/src/+/main:v8/' +
    `${file.replace(/\\/g, '/')}?l=${line}&c=${col}`
  );
}

/**
 * `UnwrapTNodeTypeName`: `TNode<Foo>` -> `Foo`.
 * @param {string} generates
 * @returns {string}
 */
export function unwrapTNodeTypeName(generates) {
  if (
    generates.length < 7 ||
    generates.slice(0, 6) !== 'TNode<' ||
    generates[generates.length - 1] !== '>'
  ) {
    throw new Error(`generated type "${generates}" should be of the form "TNode<...>"`);
  }
  return generates.slice(6, generates.length - 1);
}
