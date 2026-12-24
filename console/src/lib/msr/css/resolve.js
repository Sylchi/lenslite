/**
 * CSS cascade resolution.
 *
 * Given stylesheets (and an element's inline `style` attribute), the resolver
 * picks one declaration per longhand property using the cascade order:
 * importance, then inline style, then selector specificity, then source order.
 * Inherited properties fall back to the parent's computed style; everything
 * else falls back to an initial value.
 *
 * Shorthands `margin`, `padding` and `border-{width,style,color}` are expanded
 * to longhands so a later longhand can override part of a shorthand. No
 * layout, units conversion or value validation is performed: computed values
 * are the winning declaration strings.
 */

import { matchesSelector, parseSelector } from '../html/selectors.js';
import { parseDeclarations, parseStylesheet } from './parse.js';

/** Properties that inherit by default. */
export const INHERITED_PROPERTIES = new Set([
  'color', 'cursor', 'direction', 'font', 'font-family', 'font-size',
  'font-style', 'font-variant', 'font-weight', 'letter-spacing', 'line-height',
  'list-style', 'list-style-image', 'list-style-position', 'list-style-type',
  'quotes', 'text-align', 'text-indent', 'text-transform', 'visibility',
  'white-space', 'word-spacing',
]);

/** Initial values for the properties the resolver understands. */
export const INITIAL_VALUES = new Map([
  ['color', 'black'],
  ['background-color', 'transparent'],
  ['display', 'inline'],
  ['visibility', 'visible'],
  ['opacity', '1'],
  ['font-size', '16px'],
  ['font-style', 'normal'],
  ['font-weight', '400'],
  ['font-family', 'serif'],
  ['line-height', 'normal'],
  ['text-align', 'start'],
  ['text-transform', 'none'],
  ['white-space', 'normal'],
  ['margin-top', '0'],
  ['margin-right', '0'],
  ['margin-bottom', '0'],
  ['margin-left', '0'],
  ['padding-top', '0'],
  ['padding-right', '0'],
  ['padding-bottom', '0'],
  ['padding-left', '0'],
  ['border-top-width', 'medium'],
  ['border-right-width', 'medium'],
  ['border-bottom-width', 'medium'],
  ['border-left-width', 'medium'],
  ['border-top-style', 'none'],
  ['border-right-style', 'none'],
  ['border-bottom-style', 'none'],
  ['border-left-style', 'none'],
  ['border-top-color', 'currentcolor'],
  ['border-right-color', 'currentcolor'],
  ['border-bottom-color', 'currentcolor'],
  ['border-left-color', 'currentcolor'],
]);

const SIDE_SHORTHANDS = new Set([
  'margin', 'padding', 'border-width', 'border-style', 'border-color',
]);

/**
 * Compute a selector's specificity as `[ids, classes, types]`.
 * @param {string} selector
 * @returns {[number, number, number]}
 */
export function specificity(selector) {
  const list = parseSelector(selector);
  /** @type {[number, number, number]} */
  let best = [0, 0, 0];
  for (const complex of list) {
    const value = complexSpecificity(complex);
    if (compareSpecificity(value, best) > 0) best = value;
  }
  return best;
}

/**
 * @param {import('../html/selectors.js').Complex} complex
 * @returns {[number, number, number]}
 */
function complexSpecificity(complex) {
  /** @type {[number, number, number]} */
  const result = [0, 0, 0];
  for (const part of complex) {
    for (const simple of part.compound) {
      if (simple.type === 'id') result[0]++;
      else if (simple.type === 'class' || simple.type === 'attribute') result[1]++;
      else if (simple.type === 'type') result[2]++;
      else if (simple.type === 'pseudo') {
        if (simple.name === 'not') {
          let best = /** @type {[number,number,number]} */ ([0, 0, 0]);
          for (const inner of simple.args) {
            const value = complexSpecificity(inner);
            if (compareSpecificity(value, best) > 0) best = value;
          }
          result[0] += best[0];
          result[1] += best[1];
          result[2] += best[2];
        } else {
          result[1]++;
        }
      }
    }
  }
  return result;
}

/**
 * @param {[number,number,number]} a
 * @param {[number,number,number]} b
 */
function compareSpecificity(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

/** @typedef {{value:string, important:boolean, inline:boolean, specificity:[number,number,number], order:number}} Winner */

export class StyleResolver {
  /**
   * @param {Array<string|import('./parse.js').Stylesheet|import('./parse.js').Rule[]>} [sheets]
   */
  constructor(sheets = []) {
    /** @type {Array<{selector:string, specificity:[number,number,number], declarations:import('./parse.js').Declaration[], order:number}>} */
    this.rules = [];
    /** @type {string[]} */
    this.skipped = [];
    this._order = 0;
    /** @type {WeakMap<object, ComputedStyle>} */
    this._cache = new WeakMap();
    for (const sheet of sheets) this._addSheet(sheet);
  }

  /** @param {string|import('./parse.js').Stylesheet|import('./parse.js').Rule[]} sheet */
  _addSheet(sheet) {
    let rules;
    try {
      if (typeof sheet === 'string') rules = parseStylesheet(sheet).rules;
      else if (Array.isArray(sheet)) rules = sheet;
      else if (sheet && Array.isArray(sheet.rules)) rules = sheet.rules;
      else throw new TypeError('style sheet must be CSS text, rules or a parsed stylesheet');
    } catch (error) {
      // Real pages ship CSS features we do not implement yet. Skip the sheet
      // and keep the document renderable instead of aborting navigation.
      this.skipped.push(error && error.message ? error.message : String(error));
      return;
    }
    for (const rule of rules) {
      for (const selector of rule.selectors) {
        this.rules.push({
          selector,
          specificity: specificity(selector),
          declarations: rule.declarations,
          order: this._order++,
        });
      }
    }
  }

  /**
   * Compute the style of one element. Results are cached per resolver.
   * @param {import('../html/dom.js').Element} element
   * @returns {ComputedStyle}
   */
  compute(element) {
    const cached = this._cache.get(element);
    if (cached) return cached;
    const parent = element.parentElement;
    const parentStyle = parent ? this.compute(parent) : null;

    /** @type {Map<string, Winner>} */
    const winners = new Map();
    for (const rule of this.rules) {
      if (!matchesSelector(element, rule.selector)) continue;
      for (const declaration of rule.declarations) {
        for (const [property, value] of expand(declaration.property, declaration.value)) {
          consider(winners, property, value, declaration.important, false,
            rule.specificity, rule.order);
        }
      }
    }

    const inline = element.getAttribute('style');
    if (inline) {
      for (const declaration of parseDeclarations(inline)) {
        for (const [property, value] of expand(declaration.property, declaration.value)) {
          consider(winners, property, value, declaration.important, true,
            [0, 0, 0], this._order++);
        }
      }
    }

    const style = new ComputedStyle(winners, parentStyle);
    this._cache.set(element, style);
    return style;
  }
}

/**
 * Convenience wrapper for a one-shot computation.
 * @param {import('../html/dom.js').Element} element
 * @param {Array<string|import('./parse.js').Stylesheet|import('./parse.js').Rule[]>} [sheets]
 * @returns {ComputedStyle}
 */
export function computeStyle(element, sheets = []) {
  return new StyleResolver(sheets).compute(element);
}

export class ComputedStyle {
  /**
   * @param {Map<string, Winner>} winners
   * @param {ComputedStyle|null} parent
   */
  constructor(winners, parent) {
    /** @type {Map<string, Winner>} */
    this._winners = winners;
    /** @type {ComputedStyle|null} */
    this._parent = parent;
  }

  /** @param {string} name */
  getPropertyValue(name) {
    const key = normalizeProperty(name);
    const winner = this._winners.get(key);
    if (winner) return winner.value;
    if (INHERITED_PROPERTIES.has(key) && this._parent) {
      return this._parent.getPropertyValue(key);
    }
    return INITIAL_VALUES.get(key) ?? '';
  }

  /** @param {string} name @returns {''|'important'} */
  getPropertyPriority(name) {
    const winner = this._winners.get(normalizeProperty(name));
    return winner && winner.important ? 'important' : '';
  }

  /** @param {string} name */
  has(name) {
    const key = normalizeProperty(name);
    if (this._winners.has(key)) return true;
    if (INHERITED_PROPERTIES.has(key) && this._parent) return this._parent.has(key);
    return INITIAL_VALUES.has(key);
  }

  /**
   * True when this element itself declares `name` (inline or a matching
   * rule), ignoring inheritance and initial values. Renderers use this to
   * tell an author declaration apart from the UA default.
   * @param {string} name
   */
  hasDeclaration(name) {
    return this._winners.has(normalizeProperty(name));
  }

  /** All declared and inherited longhands as a plain object. */
  toObject() {
    /** @type {Record<string,string>} */
    const out = this._parent ? this._parent.toObject() : {};
    for (const [property, winner] of this._winners) out[property] = winner.value;
    return out;
  }
}

/**
 * @param {Map<string, Winner>} winners
 * @param {string} property
 * @param {string} value
 * @param {boolean} important
 * @param {boolean} inline
 * @param {[number,number,number]} spec
 * @param {number} order
 */
function consider(winners, property, value, important, inline, spec, order) {
  const key = normalizeProperty(property);
  /** @type {Winner} */
  const candidate = { value, important, inline, specificity: spec, order };
  const current = winners.get(key);
  if (!current || beats(candidate, current)) winners.set(key, candidate);
}

/** @param {Winner} a @param {Winner} b */
function beats(a, b) {
  if (a.important !== b.important) return a.important;
  if (a.inline !== b.inline) return a.inline;
  const spec = compareSpecificity(a.specificity, b.specificity);
  if (spec !== 0) return spec > 0;
  return a.order > b.order;
}

/** @param {string} name */
function normalizeProperty(name) {
  const text = String(name).trim();
  return text.startsWith('--') ? text : text.toLowerCase();
}

/**
 * Expand a declaration into longhands. Returns one pair for normal properties.
 * @param {string} property
 * @param {string} value
 * @returns {Array<[string,string]>}
 */
export function expand(property, value) {
  const name = property.toLowerCase();
  if (!SIDE_SHORTHANDS.has(name)) return [[property, value]];
  const parts = splitValue(value);
  if (parts.length < 1 || parts.length > 4) return [[property, value]];
  let [top, right, bottom, left] = parts;
  if (parts.length === 1) {
    right = bottom = left = top;
  } else if (parts.length === 2) {
    bottom = top;
    left = right;
  } else if (parts.length === 3) {
    left = right;
  } else {
    [top, right, bottom, left] = parts;
  }
  return [
    [sideProperty(name, 'top'), top],
    [sideProperty(name, 'right'), right],
    [sideProperty(name, 'bottom'), bottom],
    [sideProperty(name, 'left'), left],
  ];
}

/**
 * Map a box shorthand and a side to its longhand name. `margin`/`padding` use
 * `name-side`; `border-*` uses `border-side-*`.
 * @param {string} shorthand
 * @param {string} side
 */
function sideProperty(shorthand, side) {
  if (shorthand.startsWith('border-')) {
    return `border-${side}-${shorthand.slice('border-'.length)}`;
  }
  return `${shorthand}-${side}`;
}

/**
 * Split a value on top-level whitespace, respecting strings and parentheses.
 * @param {string} value
 * @returns {string[]}
 */
function splitValue(value) {
  /** @type {string[]} */
  const parts = [];
  let depth = 0;
  let quote = '';
  let current = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quote) {
      current += ch;
      if (ch === '\\' && i + 1 < value.length) { current += value[++i]; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (depth === 0 && /\s/.test(ch)) {
      if (current) { parts.push(current); current = ''; }
      continue;
    }
    current += ch;
  }
  if (current) parts.push(current);
  return parts;
}
