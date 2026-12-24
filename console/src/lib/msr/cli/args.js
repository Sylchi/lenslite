/**
 * Command-line argument parsing shared by the msr entry point.
 *
 * Flags may be written as `--key value`, `--key=value`, or `-o value`. Flags
 * listed in {@link BOOLEAN_FLAGS} never consume the following token, so
 * `msr build --permissive app.cpp` treats `app.cpp` as a source file rather
 * than as the value of `--permissive`.
 */

/**
 * Flags that are switches. A switch followed by a non-flag token still leaves
 * that token positional. Commands with their own parser (`msr sh`) do not
 * use this module.
 */
export const BOOLEAN_FLAGS = new Set([
  'progress',
  'json',
  'permissive',
  'dump',
  'kernel',
  'wasi',
  'no-progress',
  'no-write',
  'no-vsync',
  'no-codegen',
  'list',
  'pointer-compression',
  'no-pointer-compression',
  'sandbox',
  'no-sandbox',
  'no-hash',
  'no-md5',
  'strict-only',
  'quiet',
  'tests',
  'help',
  'version',
  'write',
  'force',
  'stdout',
  'check',
  'symbols',
  'keep-symbols',
  'v2-only',
  'v3-only',
  'long',
  'save',
  'grant',
  'downgrade',
  'keep-data',
  'no-replace',
  'no-v2',
  'redact',
  'text',
  'deep',
]);

/**
 * Parse an argv slice into flags and positionals.
 *
 * @param {string[]} argv
 * @param {{booleans?: Set<string>}} [opts]
 * @returns {{flags: Record<string, string|boolean>, positional: string[]}}
 */
export function parseArgs(argv, opts = {}) {
  const booleans = opts.booleans || BOOLEAN_FLAGS;
  /** @type {Record<string, string|boolean>} */
  const flags = {};
  /** @type {string[]} */
  const positional = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-o' || a === '-o=') {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        flags.out = next;
        i++;
      } else {
        flags.out = true;
      }
    } else if (a.startsWith('-o=')) {
      flags.out = a.slice(3);
    } else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
        continue;
      }
      const name = a.slice(2);
      if (booleans.has(name)) {
        flags[name] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        flags[name] = next;
        i++;
      } else {
        flags[name] = true;
      }
    } else {
      positional.push(a);
    }
  }

  return { flags, positional };
}

/**
 * Interpret an argv flag as a boolean, accepting `--flag`, `--flag=1`,
 * `--flag=true`, `--flag=on` and their false counterparts.
 *
 * @param {Record<string, string|boolean>} flags
 * @param {string} name
 * @returns {boolean}
 */
export function flagEnabled(flags, name) {
  const value = flags[name];
  if (value === undefined) return false;
  if (value === true) return true;
  const text = String(value).trim().toLowerCase();
  return !(text === '0' || text === 'false' || text === 'off' || text === 'no');
}

/**
 * Return a flag's string value, or `undefined` for a switch/absent flag.
 * Commands use this instead of open-coding the `true`/`false` check.
 *
 * @param {string|boolean|undefined} value
 * @returns {string|undefined}
 */
export function flagText(value) {
  if (value === undefined || value === true || value === false) return undefined;
  return String(value);
}

/**
 * Parse a flag as a base-10 integer.
 *
 * An absent or `false` flag yields `undefined`; a bare switch (`--timeout`
 * with no value) and a non-numeric value both throw the supplied error type,
 * so value-taking options fail loudly instead of falling back to a default.
 *
 * @param {string|boolean|undefined} value
 * @param {string} message
 * @param {new (message: string) => Error} [ErrorType]
 * @returns {number|undefined}
 */
export function flagInteger(value, message, ErrorType = Error) {
  if (value === undefined || value === false) return undefined;
  if (value === true) throw new ErrorType(message);
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isInteger(parsed)) throw new ErrorType(message);
  return parsed;
}

/**
 * Split a comma-separated flag into trimmed, non-empty values.
 *
 * @param {string|boolean|undefined} value
 * @returns {string[]|undefined}
 */
export function parseList(value) {
  if (value === undefined || value === true || value === false) return undefined;
  return String(value).split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * Parse `--define K=V[,K=V]` into an object. A name without `=` gets value 1,
 * matching the C preprocessor convention.
 *
 * @param {string|boolean|undefined} value
 * @returns {Record<string, string>|undefined}
 */
export function parseDefines(value) {
  const entries = parseList(value);
  if (!entries) return undefined;
  return Object.fromEntries(entries.map((kv) => {
    const i = kv.indexOf('=');
    return i < 0 ? [kv, '1'] : [kv.slice(0, i), kv.slice(i + 1)];
  }));
}
