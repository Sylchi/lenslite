/**
 * The machine boundary.
 *
 * Everything above this list is owned code and data in the address space:
 * byte semantics, files, protocol state machines, compiler and runtime. The
 * names below are the only transfers that need the CPU and firmware to move
 * bytes, schedule work, supply time or provide host random bytes. The entropy
 * capability is a host dependency, not an owned or verified entropy source.
 *
 * This is a declaration, not a dependency: a capability is data on
 * `globalThis.capabilities`, and the freestanding installer fills it. Missing
 * entries fail at the call site, never through a hidden fallback.
 */

export const CAPABILITIES = Object.freeze([
  'fs',
  'os',
  'child',
  'net',
  'workers',
  'mem',
  'entropy',
]);

/**
 * @param {any} [set]
 * @returns {string[]} the missing capability names
 */
export function missingCapabilities(set) {
  const capabilities = set || (typeof globalThis !== 'undefined' && globalThis.capabilities);
  if (!capabilities) return CAPABILITIES.slice();
  return CAPABILITIES.filter((name) => !capabilities[name]);
}

/**
 * @param {any} [set]
 * @returns {any}
 */
export function assertCapabilities(set) {
  const missing = missingCapabilities(set);
  if (missing.length) {
    throw new Error(`machine capabilities missing: ${missing.join(', ')}`);
  }
  return set || globalThis.capabilities;
}
