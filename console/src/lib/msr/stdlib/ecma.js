/**
 * ECMAScript well-known symbols.
 *
 * The `Symbol` constructor defines a fixed set of well-known symbols
 * (ECMA-262 §6.1.5.1, "Well-Known Symbols"). A compiler or runtime needs their
 * names to recognise `Symbol.iterator` and friends without re-deriving the
 * table from the specification text. `notation` is the spec's `%Symbol.x%`
 * spelling; `legacy` is the pre-ES2015 `@@x` alias still accepted by some
 * tooling.
 */

/** @type {Readonly<Record<string, Readonly<{notation: string, legacy: string}>>>} */
export const WELL_KNOWN_SYMBOLS = Object.freeze({
  asyncIterator: Object.freeze({ notation: '%Symbol.asyncIterator%', legacy: '@@asyncIterator' }),
  hasInstance: Object.freeze({ notation: '%Symbol.hasInstance%', legacy: '@@hasInstance' }),
  isConcatSpreadable: Object.freeze({ notation: '%Symbol.isConcatSpreadable%', legacy: '@@isConcatSpreadable' }),
  iterator: Object.freeze({ notation: '%Symbol.iterator%', legacy: '@@iterator' }),
  match: Object.freeze({ notation: '%Symbol.match%', legacy: '@@match' }),
  matchAll: Object.freeze({ notation: '%Symbol.matchAll%', legacy: '@@matchAll' }),
  replace: Object.freeze({ notation: '%Symbol.replace%', legacy: '@@replace' }),
  search: Object.freeze({ notation: '%Symbol.search%', legacy: '@@search' }),
  species: Object.freeze({ notation: '%Symbol.species%', legacy: '@@species' }),
  split: Object.freeze({ notation: '%Symbol.split%', legacy: '@@split' }),
  toPrimitive: Object.freeze({ notation: '%Symbol.toPrimitive%', legacy: '@@toPrimitive' }),
  toStringTag: Object.freeze({ notation: '%Symbol.toStringTag%', legacy: '@@toStringTag' }),
  unscopables: Object.freeze({ notation: '%Symbol.unscopables%', legacy: '@@unscopables' }),
});

/** The property names in specification order. */
export const WELL_KNOWN_SYMBOL_NAMES = Object.freeze(Object.keys(WELL_KNOWN_SYMBOLS));

/**
 * Resolve a property name, `%Symbol.x%` notation or `@@x` legacy spelling.
 * @param {string} name
 * @returns {string|undefined} the canonical property name
 */
export function wellKnownSymbolName(name) {
  if (Object.hasOwn(WELL_KNOWN_SYMBOLS, name)) return name;
  for (const [key, entry] of Object.entries(WELL_KNOWN_SYMBOLS)) {
    if (entry.notation === name || entry.legacy === name) return key;
  }
  return undefined;
}

export default WELL_KNOWN_SYMBOLS;
