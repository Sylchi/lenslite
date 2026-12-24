/**
 * HTML renderer: mini flow layout + UA-styled form controls → pixels.
 *
 * The pipeline mirrors `lib/svg`: a strict DOM from `lib/html`, cascade from
 * `lib/css`, glyph metrics from the SVG `TextMeasure`, and the same scanline
 * `Surface` rasterizer. Output is a straight-alpha `Surface`; `toFramebuffer`
 * rows are BGRX because that is what a UEFI GOP blitter reads — the `.svg` and
 * `.html` paths share that byte contract everywhere downstream.
 */

import { Surface } from '../svg/index.js';
import { layoutDocument } from './layout.js';
import { Painter } from './paint.js';
import { isDisabled, widgetKind } from './form.js';

export { layoutDocument } from './layout.js';
export { Painter } from './paint.js';
export {
  THEME,
  BUTTON_SIZE,
  controlType,
  widgetKind,
  isDisabled,
  controlValue,
  selectedOptionText,
  WIDGETS,
  textContent,
} from './form.js';
export { splitWhitespace, TextMeasure } from './text.js';
export {
  typedStyle,
  parseLength,
  displayOf,
  BLOCK_TAGS,
  INLINE_TAGS,
  WIDGET_TAGS,
  UA_MARGINS,
  UA_PADDING,
  UA_FONT_SIZES,
} from './style.js';

/**
 * Render an HTML document (or any element subtree) to a `Surface`.
 *
 * @param {any} document Document from `lib/html`, or an element to render
 * @param {{width:number, height?:number, fonts:import('../svg/index.js').FontCollection,
 *          sheets?:string|Array<object>, background?:object|string|null,
 *          root?:any}} options
 * @returns {Surface}
 */
export function renderHtml(document, options = {}) {
  const root = options.root ?? (document.documentElement ?? document);
  const { box, tools } = layoutDocument(root, options);
  const width = options.width;
  const height = Math.max(options.height ?? 1, Math.ceil(box.height));
  const surface = new Surface(width, height, { background: options.background ?? null });
  new Painter(surface, { measure: tools.measure }).paint(box);
  return surface;
}

/**
 * Render to BGRX framebuffer rows (the GOP contract shared with `lib/svg`).
 * @param {any} document @param {object} options @returns
 * {{width:number, height:number, data:Uint8Array}}
 */
export function renderHtmlToFramebuffer(document, options = {}) {
  const surface = renderHtml(document, options);
  const height = surface.height;
  return {
    width: surface.width,
    height,
    data: surface.toFramebuffer(options.framebuffer),
  };
}

/**
 * Apply control activation (a click) to a widget element. State lives in
 * attributes, so the caller repaints after activation to see the change.
 *
 *  - checkbox: toggles `checked`
 *  - radio: checks itself and unchecks every other radio with the same
 *    `name` inside the same form scope
 *  - everything else: no visible state to change
 *
 * @param {any} element
 * @returns {boolean} true when the DOM changed
 */
export function activateControl(element) {
  if (element.nodeType !== 1 || isDisabled(element)) return false;
  const kind = widgetKind(element);
  if (kind === 'checkbox') {
    if (element.hasAttribute('checked')) {
      element.removeAttribute('checked');
    } else {
      element.setAttribute('checked', '');
    }
    return true;
  }
  if (kind === 'radio') {
    const name = element.getAttribute('name') ?? '';
    const group = name === '' ? [element] : radioGroup(element, name);
    for (const peer of group) {
      if (peer === element) continue;
      peer.removeAttribute('checked');
    }
    element.setAttribute('checked', '');
    return true;
  }
  return false;
}

/**
 * Radios in the same group: same `name`, same owning `<form>` (or whole
 * document when the control has no form owner).
 * @param {any} element @param {string} name
 * @returns {Array<any>}
 */
function radioGroup(element, name) {
  let scope = element;
  while (scope && scope.nodeType === 1 && scope.localName !== 'form') {
    scope = scope.parentNode;
  }
  const root = scope && scope.nodeType === 1 ? scope : element.ownerDocument;
  /** @type {Array<any>} */
  const out = [];
  const visit = (node) => {
    for (const child of node.childNodes ?? []) {
      if (child.nodeType !== 1) continue;
      if (child.localName === 'input' &&
        (child.getAttribute('type') ?? '').toLowerCase() === 'radio' &&
        (child.getAttribute('name') ?? '') === name) {
        out.push(child);
      }
      visit(child);
    }
  };
  visit(root);
  if (!out.includes(element)) out.push(element);
  return out;
}
