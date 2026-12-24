/**
 * Torque build flags and target architecture sizes.
 *
 * V8's `torque` executable is compiled with the same defines as the rest of
 * V8.  msr is standalone, so it takes the flags as data.  The defaults below
 * match Node's checked-in gyp configuration on a 64-bit machine without pointer
 * compression and without the V8 sandbox.
 */

/**
 * @typedef {object} Target
 * @property {boolean} pointerCompression
 * @property {boolean} sandbox
 * @property {number} taggedSize
 * @property {number} rawPtrSize
 * @property {number} externalPointerSize
 * @property {number} cppHeapPointerSize
 * @property {number} trustedPointerSize
 * @property {number} protectedPointerSize
 * @property {Record<string, boolean>} flags
 */

/**
 * Default Torque build flags.  Keep this list in sync with the `BuildFlags`
 * constructor in deps/v8/src/torque/torque-parser.cc.
 *
 * @param {{pointerCompression?: boolean, sandbox?: boolean}} [options]
 * @returns {Record<string, boolean>}
 */
export function defaultBuildFlags({ pointerCompression = false, sandbox = false } = {}) {
  const taggedSize = pointerCompression ? 4 : 8;
  return {
    V8_EXTERNAL_CODE_SPACE: false,
    TAGGED_SIZE_8_BYTES: taggedSize === 8,
    V8_ENABLE_UNDEFINED_DOUBLE: false,
    V8_ENABLE_EXPERIMENTAL_TSA_BUILTINS: false,
    V8_ENABLE_EXPERIMENTAL_TSA_BUILTINS_WITHOUT_TQ_TO_TSA: false,
    V8_INTL_SUPPORT: true,
    V8_ENABLE_SWISS_NAME_DICTIONARY: false,
    V8_ENABLE_JAVASCRIPT_PROMISE_HOOKS: false,
    V8_ENABLE_CONTINUATION_PRESERVED_EMBEDDER_DATA: true,
    TRUE_FOR_TESTING: true,
    FALSE_FOR_TESTING: false,
    V8_SCRIPTORMODULE_LEGACY_LIFETIME: false,
    V8_ENABLE_WEBASSEMBLY: true,
    WASM_CODE_POINTER_NEEDS_PADDING: taggedSize === 8,
    V8_ENABLE_SANDBOX: sandbox,
    DEBUG: false,
    V8_ENABLE_DRUMBRAKE: false,
    V8_ENABLE_SEEDED_ARRAY_INDEX_HASH: true,
  };
}

/**
 * Build a target description from CLI options.
 *
 * @param {{
 *   pointerCompression?: boolean,
 *   sandbox?: boolean,
 *   flags?: Record<string, boolean>,
 *   buildFlags?: string|string[],
 * }} [options]
 * @returns {Target}
 */
export function makeTarget(options = {}) {
  const pointerCompression = !!options.pointerCompression;
  const sandbox = !!options.sandbox;
  const flags = defaultBuildFlags({ pointerCompression, sandbox });
  for (const [name, value] of Object.entries(options.flags || {})) {
    flags[name] = !!value;
  }
  for (const item of normalizeList(options.buildFlags)) {
    const eq = item.indexOf('=');
    if (eq === -1) {
      flags[item] = true;
      continue;
    }
    const name = item.slice(0, eq).trim();
    const raw = item.slice(eq + 1).trim();
    if (!name) throw new Error(`invalid build flag: ${item}`);
    if (raw === '0' || raw === 'false' || raw === 'FALSE' || raw === 'off') {
      flags[name] = false;
    } else if (raw === '1' || raw === 'true' || raw === 'TRUE' || raw === 'on') {
      flags[name] = true;
    } else {
      throw new Error(`invalid boolean build flag value: ${item}`);
    }
  }

  const taggedSize = pointerCompression ? 4 : 8;
  const rawPtrSize = 8;
  return {
    pointerCompression,
    sandbox,
    taggedSize,
    rawPtrSize,
    externalPointerSize: sandbox ? taggedSize : rawPtrSize,
    cppHeapPointerSize: pointerCompression ? 4 : rawPtrSize,
    trustedPointerSize: sandbox ? 4 : taggedSize,
    protectedPointerSize: taggedSize,
    flags,
  };
}

/**
 * @param {string|string[]|undefined|null} value
 * @returns {string[]}
 */
function normalizeList(value) {
  if (value === undefined || value === null) return [];
  const list = Array.isArray(value) ? value : [String(value)];
  const out = [];
  for (const item of list) {
    for (const part of String(item).split(',')) {
      const trimmed = part.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

/**
 * Read a build flag the way `BuildFlags::GetFlag` does, rejecting unknown
 * names so typos in `@if` annotations don't silently change the output.
 *
 * @param {Target} target
 * @param {string} name
 * @param {string} [production]
 * @returns {boolean}
 */
export function getBuildFlag(target, name, production = '@if') {
  if (!Object.prototype.hasOwnProperty.call(target.flags, name)) {
    throw new Error(
      `Unknown flag used in ${production}: ${name}. ` +
        'Please add it to the list in BuildFlags.',
    );
  }
  return target.flags[name];
}
