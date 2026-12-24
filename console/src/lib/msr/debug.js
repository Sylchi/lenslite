/**
 * Diagnostic switches, set explicitly.
 *
 * Nothing here reads the process environment. A build must not change behavior
 * because a caller inherited a variable from a shell: switches come from the
 * command line (`--set NAME=VALUE`, `--debug NAME`, `--trace NAME`) or from an
 * embedder calling {@link configure}. Same source, same arguments, same output.
 *
 * Use:
 *
 * - {@link env} for a raw string or an equality switch (`=== 'dump'`)
 * - {@link debug} for a truthy toggle (`--debug CALL`)
 * - {@link flag} for the strict `1` convention
 * - {@link number} for a numeric threshold or level
 *
 * The vocabulary is documented in `README.md`.
 */

/**
 * Switch table keyed by full spelling (`MSR_DEBUG_CALL`). `null` prototype
 * keeps the hot path to one property load instead of a `Map` lookup plus an
 * `MSR_` prefix allocation on every call.
 * @type {Record<string, string>}
 */
let switches = Object.create(null);

/**
 * Replace every switch. Values are stringified; `undefined`/`false` clear the
 * entry. Pass either bare (`DEBUG_CALL`) or full (`MSR_DEBUG_CALL`) names.
 *
 * @param {Record<string, string|number|boolean|undefined|null>} [values]
 */
export function configure(values = {}) {
  switches = Object.create(null);
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined || value === null || value === false) continue;
    switches[name.startsWith('MSR_') ? name : `MSR_${name}`] = String(value);
  }
}

/** Drop every switch (tests and embedders that reuse a process). */
export function reset() {
  switches = Object.create(null);
}

/**
 * Read a switch by bare name (`'DEBUG_CALL'`) or full name
 * (`'MSR_DEBUG_CALL'`). Returns `undefined` when unset.
 *
 * @param {string} name
 * @returns {string|undefined}
 */
export function env(name) {
  const key = name.startsWith('MSR_') ? name : `MSR_${name}`;
  return switches[key];
}

/**
 * Truthy toggle: any non-empty value enables it.
 *
 * @param {string} name
 * @returns {boolean}
 */
export function debug(name) {
  return Boolean(env(name));
}

/**
 * Strict flag: only the value `1` enables it.
 *
 * @param {string} name
 * @returns {boolean}
 */
export function flag(name) {
  return env(name) === '1';
}

/**
 * Numeric switch. Unset or empty values use `fallback`; other non-numeric
 * values become `NaN`.
 *
 * @param {string} name
 * @param {number} [fallback]
 * @returns {number}
 */
export function number(name, fallback = 0) {
  const value = env(name);
  if (value === undefined || value === '') return fallback;
  return Number(value);
}

/**
 * Split global switches out of an argv slice. Accepted forms:
 *
 *   --set NAME=VALUE     one switch (repeatable)
 *   --debug NAME[=VALUE] `DEBUG_NAME` (value defaults to `1`)
 *   --trace NAME[=VALUE] `TRACE_NAME` (value defaults to `1`)
 *
 * Everything else is returned untouched, so commands keep their own grammar.
 *
 * @param {string[]} argv
 * @returns {{argv: string[], values: Record<string, string>}}
 */
export function extractSwitches(argv) {
  /** @type {string[]} */
  const rest = [];
  /** @type {Record<string, string>} */
  const values = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--set') {
      const pair = argv[++i];
      if (pair === undefined) throw new Error('--set needs NAME=VALUE');
      const eq = pair.indexOf('=');
      if (eq <= 0) throw new Error(`--set needs NAME=VALUE, got '${pair}'`);
      values[pair.slice(0, eq)] = pair.slice(eq + 1);
      continue;
    }
    if (arg === '--debug' || arg === '--trace') {
      const pair = argv[++i];
      if (pair === undefined) throw new Error(`${arg} needs NAME`);
      const eq = pair.indexOf('=');
      const prefix = arg === '--debug' ? 'DEBUG' : 'TRACE';
      const name = (eq < 0 ? pair : pair.slice(0, eq)).toUpperCase();
      const value = eq < 0 ? '1' : pair.slice(eq + 1);
      values[`${prefix}_${name}`] = value;
      continue;
    }
    rest.push(arg);
  }
  return { argv: rest, values };
}
