/**
 * Portable CSS parsing and cascade resolution.
 *
 *   parseStylesheet(source)          -> { rules, source }
 *   parseDeclarations(source)        -> [{ property, value, important }]
 *   specificity(selector)            -> [ids, classes, types]
 *   computeStyle(element, sheets)    -> ComputedStyle
 *   new StyleResolver(sheets)        -> reusable resolver with a per-element cache
 *
 * Only the cascade is modelled: no layout, media queries or value
 * normalisation. Unsupported at-rules and malformed selectors throw a
 * `SyntaxError` with a position.
 */

export { parseStylesheet, parseDeclarations, splitSelectorList } from './parse.js';
export {
  StyleResolver,
  ComputedStyle,
  computeStyle,
  specificity,
  expand,
  INHERITED_PROPERTIES,
  INITIAL_VALUES,
} from './resolve.js';
