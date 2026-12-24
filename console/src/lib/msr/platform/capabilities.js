/**
 * Capability accessors.
 *
 * The binary defines its own capabilities as data on `globalThis`. There is no
 * ambient module loader, no validation list, no dependent state and no boundary
 * to cross: a filesystem, network stack, scheduler or firmware fact is an
 * implementation in the same address space as the compiler.
 *
 * `globalThis.capabilities` is the namespace for those implementations. The
 * freestanding installer fills it; an embedder that wants different data calls
 * {@link setCapabilities} or assigns the same names.
 */

/** @returns {any} */
function globalCapabilities() {
  return globalThis.capabilities ||
    (globalThis.capabilities = Object.create(null));
}

/** @type {any} */
let installed = null;

/**
 * Select a capability namespace. No validation: the implementations are data,
 * and a missing entry is simply `undefined` at the call site that asked.
 * @param {any} capabilities
 */
export function setCapabilities(capabilities) {
  installed = capabilities || null;
  return installed;
}

/** @returns {any} */
export function capabilities() {
  return installed || globalCapabilities();
}

/**
 * Read one capability. Falls back to the same name at global scope, which is
 * where the freestanding installer publishes the standard library.
 * @param {string} name
 * @returns {any}
 */
export function requireCapability(name) {
  const set = capabilities();
  return (set && set[name]) ?? globalThis[name];
}
