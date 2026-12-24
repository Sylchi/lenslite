/**
 * HTML form control rendering ("widgets").
 *
 * Each widget kind maps one HTML element to two operations:
 *
 *  - `measure(element, style, tools)` — intrinsic size in px; the layout
 *    engine treats the result as an atomic inline box.
 *  - `paint(painter, frag, tools)` — control chrome onto a `Surface`.
 *
 * Chrome is UA-styled from a fixed mini theme; author CSS overrides
 * `color`, `background-color`, `border-color` and `font-*` through the
 * cascade. State is read from attributes at paint time, so after a style/
 * attribute mutation the caller just re-runs the painter. Widgets never
 * silently approximate: state the engine cannot honor throws.
 */

import {
  parseColor,
  roundedRectSegments,
  ellipseSegments,
  flattenPath,
} from '../svg/index.js';

/** Mini UA theme (single source of truth for control chrome). */
export const THEME = {
  buttonFace: parseColor('#efefef'),
  buttonText: parseColor('#000000'),
  buttonBorder: parseColor('#767676'),
  fieldFace: parseColor('#ffffff'),
  fieldText: parseColor('#000000'),
  placeholder: parseColor('#757575'),
  checkboxBorder: parseColor('#767676'),
  checkboxFace: parseColor('#ffffff'),
  accent: parseColor('#0064c8'),
  checkmark: parseColor('#ffffff'),
  disabled: parseColor('#8a8a8a'),
  disabledFace: parseColor('#ebebeb'),
  track: parseColor('#d9d9d9'),
  thumb: parseColor('#f1f1f1'),
  thumbBorder: parseColor('#8a8a8a'),
};

/** Checkbox/radio glyph box (the CSS UA default 13px square). */
export const BUTTON_SIZE = 13;

/** Padding inside button-like control faces. */
export const BUTTON_PADDING = { x: 9, y: 4.5 };

/**
 * Resolved control type. Unknown input types fall back to `text` (the HTML
 * behavior); `hidden` inputs never get a box.
 * @param {any} element
 */
export function controlType(element) {
  const tag = element.localName;
  if (tag === 'button') return 'button-label';
  if (tag === 'textarea') return 'textarea';
  if (tag === 'select') return 'select';
  const raw = (element.getAttribute('type') ?? 'text').trim().toLowerCase();
  switch (raw) {
    case 'button': return 'button-label';
    case 'submit': case 'reset': case 'checkbox': case 'radio':
    case 'password': case 'range': case 'color': case 'file':
      return raw;
    case 'hidden': return 'hidden';
    default:
      return 'text';
  }
}

/**
 * Disabled state including an ancestor disabled `<fieldset>` (controls in
 * its `<legend>` stay enabled, matching the HTML rule).
 * @param {any} element
 */
export function isDisabled(element) {
  if (element.hasAttribute('disabled')) return true;
  for (let node = element.parentElement; node; node = node.parentElement) {
    if (node.localName === 'fieldset' && node.hasAttribute('disabled')) {
      let inLegend = false;
      for (let p = element.parentElement; p && p !== node; p = p.parentElement) {
        if (p.localName === 'legend') inLegend = true;
      }
      if (!inLegend) return true;
    }
  }
  return false;
}

/**
 * Widget kind of an element, or null when it does not render a box.
 * @param {any} element
 */
export function widgetKind(element) {
  if (element.localName === 'img' || element.localName === 'svg') return 'resource';
  const type = controlType(element);
  return type === 'hidden' ? null : type;
}

/** Concatenated text content of an element subtree. */
export function textContent(node) {
  if (node.nodeType === 3) return node.data;
  if (node.nodeType !== 1) return '';
  let out = '';
  for (const child of node.childNodes) out += textContent(child);
  return out;
}

/** Value shown in button-like faces. */
export function controlValue(element) {
  switch (controlType(element)) {
    case 'submit': return element.getAttribute('value') ?? 'Submit';
    case 'reset': return element.getAttribute('value') ?? 'Reset';
    case 'button-label': return textContent(element).trim() ||
      (element.getAttribute('value') ?? '');
    default: return element.getAttribute('value') ?? '';
  }
}

/** Text of the selected `<option>`, or the first one (tree order). */
export function selectedOptionText(element) {
  /** @type {Array<any>} */
  const options = [];
  const visit = (node) => {
    for (const child of node.childNodes ?? []) {
      if (child.nodeType !== 1) continue;
      if (child.localName === 'option') options.push(child);
      else if (child.localName === 'optgroup') visit(child);
    }
  };
  visit(element);
  if (options.length === 0) return '';
  const chosen = options.find((option) => option.hasAttribute('selected')) ??
    options[0];
  return textContent(chosen).trim();
}

/* ------------------------------------------------------------------ */
/* widget table                                                        */
/* ------------------------------------------------------------------ */

/** @type {Record<string, {measure:Function, paint:Function}>} */
export const WIDGETS = {};

/**
 * Fetched SVG and inline `<svg>` are atomic inline boxes. Their `Surface` comes
 * from the document resource loader and is cached on the source element.
 */
WIDGETS.resource = {
  measure(element, style, tools) {
    const resource = tools.resources ? tools.resources.get(element) : null;
    const surface = resource && resource.surface;
    const fallback = surface ? { width: surface.width, height: surface.height }
      : { width: 0, height: 0 };
    return {
      width: style.width ?? fallback.width,
      height: style.height ?? fallback.height,
    };
  },
  paint(painter, frag, tools) {
    const resource = tools.resources ? tools.resources.get(frag.element) : null;
    if (!resource || !resource.surface) return;
    const origin = painter.origin;
    painter.surface.composite(resource.surface, 1, {
      x: frag.x - origin.x,
      y: frag.y - origin.y,
    });
  },
};

function chromed(labelOf) {
  return {
    measure(element, style, tools) {
      const label = labelOf(element);
      const metrics = tools.measure.metrics(style);
      const base = tools.measure.width(label, style) +
        BUTTON_PADDING.x * 2 + 2;
      return {
        width: base,
        height: metrics.line + BUTTON_PADDING.y * 2 + 2,
      };
    },
    paint(painter, frag, tools) {
      paintButtonFace(painter, frag, labelOf(frag.element),
        isDisabled(frag.element), tools);
    },
  };
}

WIDGETS['button-label'] = chromed(controlValue);
WIDGETS.submit = chromed(controlValue);
WIDGETS.reset = chromed(controlValue);
WIDGETS.file = chromed(() => 'Choose File');

WIDGETS.select = {
  measure(element, style, tools) {
    const label = selectedOptionText(element);
    const metrics = tools.measure.metrics(style);
    return {
      width: (label === '' ? 0 : tools.measure.width(label, style)) + 28,
      height: metrics.line + BUTTON_PADDING.y * 2 + 2,
    };
  },
  paint(painter, frag, tools) {
    const disabled = isDisabled(frag.element);
    const face = authorBackground(frag) ??
      (disabled ? THEME.disabledFace : THEME.buttonFace);
    fillRounded(painter, frag.x, frag.y, frag.width, frag.height, 2, face);
    strokeRoundedRect(painter, frag.x, frag.y, frag.width, frag.height, 2,
      authorBorder(frag) ?? (disabled ? THEME.disabled : THEME.buttonBorder), 1);
    const label = selectedOptionText(frag.element);
    if (label !== '') {
      const style = frag.style;
      const metrics = tools.measure.metrics(style);
      const color = authorColor(frag) ??
        (disabled ? THEME.disabled : THEME.buttonText);
      painter.paintText(label, frag.x + 8,
        frag.y + frag.height / 2 + metrics.ascent - metrics.line / 2,
        style, color, frag.width - 28, frag.element);
    }
    // chevron pointing down, inset from the right edge
    const x = frag.x + frag.width - 13;
    const y = frag.y + frag.height / 2 - 2;
    painter.fillStroke([[
      { x, y }, { x: x + 3.5, y: y + 4 }, { x: x + 7, y },
    ]], authorColor(frag) ?? THEME.buttonText, 1, 'round');
  },
};

WIDGETS.checkbox = {
  measure() {
    return { width: BUTTON_SIZE, height: BUTTON_SIZE };
  },
  paint(painter, frag) {
    const disabled = isDisabled(frag.element);
    const indeterminate = frag.element.hasAttribute('indeterminate');
    const checked = frag.element.hasAttribute('checked');
    const face = disabled ? THEME.disabledFace : (authorBackground(frag) ??
      (checked && !indeterminate ? THEME.accent : THEME.checkboxFace));
    const outline = authorBorder(frag) ??
      (disabled ? THEME.disabled : THEME.checkboxBorder);

    fillRounded(painter, frag.x, frag.y, frag.width, frag.height, 2, face);
    strokeRoundedRect(painter, frag.x, frag.y, frag.width, frag.height, 2,
      outline, 1);

    if (indeterminate) {
      // dash across the middle, half-length centered
      painter.fillStroke([[
        { x: frag.x + 3, y: frag.y + 6.5 },
        { x: frag.x + 10, y: frag.y + 6.5 },
      ]], outline, 2);
    } else if (checked) {
      painter.fillStroke([[
        { x: frag.x + 3, y: frag.y + 7 },
        { x: frag.x + 5.5, y: frag.y + 9.5 },
        { x: frag.x + 10.5, y: frag.y + 3.5 },
      ]], authorColor(frag) ?? THEME.checkmark, 2, 'round');
    }
  },
};

WIDGETS.radio = {
  measure() {
    return { width: BUTTON_SIZE, height: BUTTON_SIZE };
  },
  paint(painter, frag) {
    const disabled = isDisabled(frag.element);
    const checked = frag.element.hasAttribute('checked');
    const face = disabled ? THEME.disabledFace : (authorBackground(frag) ??
      THEME.checkboxFace);
    const ring = authorBorder(frag) ??
      (disabled ? THEME.disabled : THEME.checkboxBorder);
    const cx = frag.x + frag.width / 2;
    const cy = frag.y + frag.height / 2;

    fillSegments(painter, ellipseSegments(
      cx, cy, frag.width / 2 - 0.5, frag.height / 2 - 0.5), face);
    painter.fillStroke(flattenSegments(ellipseSegments(
      cx, cy, frag.width / 2 - 1, frag.height / 2 - 1)), ring, 1,
      'butt', true);
    if (checked) {
      const dot = authorColor(frag) ?? (disabled ? THEME.disabled : THEME.accent);
      fillSegments(painter, ellipseSegments(cx, cy, 4, 4), dot);
    }
  },
};

WIDGETS.text = {
  measure(element, style, tools) {
    const size = positiveInt(element.getAttribute('size'), 20);
    const metrics = tools.measure.metrics(style);
    return {
      width: size * tools.measure.charUnit(style) + 8,
      height: metrics.line + 6,
    };
  },
  paint(painter, frag, tools) {
    const { element } = frag;
    const disabled = isDisabled(element);
    const masked = controlType(element) === 'password';
    const placeholder = element.getAttribute('placeholder') ?? '';
    const value = controlValue(element);

    const face = authorBackground(frag) ??
      (disabled ? THEME.disabledFace : THEME.fieldFace);
    fillRounded(painter, frag.x, frag.y, frag.width, frag.height, 2, face);
    strokeRoundedRect(painter, frag.x, frag.y, frag.width, frag.height, 2,
      authorBorder(frag) ?? (disabled ? THEME.disabled : THEME.buttonBorder), 1);

    const shown = value !== '' ? (masked ? '\u2022'.repeat([...value].length) : value)
      : placeholder;
    if (shown === '') return;
    const color = authorColor(frag) ??
      (value === '' ? THEME.placeholder
        : (disabled ? THEME.disabled : THEME.fieldText));
    const style = frag.style;
    const metrics = tools.measure.metrics(style);
    painter.paintText(shown, frag.x + 4,
      frag.y + frag.height / 2 + metrics.ascent - metrics.line / 2,
      style, color, frag.width - 8, frag.element);
  },
};

WIDGETS.password = WIDGETS.text;

WIDGETS.textarea = {
  measure(element, style, tools) {
    const cols = positiveInt(element.getAttribute('cols'), 20);
    const rows = positiveInt(element.getAttribute('rows'), 2);
    const unit = tools.measure.charUnit(style);
    const metrics = tools.measure.metrics(style);
    return {
      width: cols * unit + 8,
      height: rows * metrics.line + 6,
    };
  },
  paint(painter, frag, tools) {
    const { element } = frag;
    const disabled = isDisabled(element);
    fillRounded(painter, frag.x, frag.y, frag.width, frag.height, 2,
      authorBackground(frag) ?? (disabled ? THEME.disabledFace : THEME.fieldFace));
    strokeRoundedRect(painter, frag.x, frag.y, frag.width, frag.height, 2,
      authorBorder(frag) ?? (disabled ? THEME.disabled : THEME.buttonBorder), 1);

    const style = frag.style;
    const metrics = tools.measure.metrics(style);
    const rows = positiveInt(element.getAttribute('rows'), 2);
    const raw = textContent(element).replace(/^\r?\n/, '');
    // textarea content is raw text: newlines and runs of spaces are preserved
    const lines = raw.split(/\r?\n/);
    const color = authorColor(frag) ?? (disabled ? THEME.disabled : THEME.fieldText);
    let baseline = frag.y + 3 + metrics.ascent;
    for (const line of lines.slice(0, rows)) {
      if (line !== '') {
        painter.paintText(line, frag.x + 4, baseline, style, color,
          frag.width - 8, frag.element);
      }
      baseline += metrics.line;
    }
  },
};

WIDGETS.range = {
  measure() {
    return { width: 130, height: 22 };
  },
  paint(painter, frag) {
    const { element } = frag;
    const min = Number(element.getAttribute('min') ?? '0');
    const max = Number(element.getAttribute('max') ?? '100');
    const value = number(element.getAttribute('value'), min);
    const span = (max - min) || 1;
    const trackY = frag.y + frag.height / 2 - 2;
    fillRounded(painter, frag.x, trackY, frag.width, 4, 2, THEME.track);
    const progress = clamp((value - min) / span, 0, 1);
    const cx = frag.x + 7 + progress * (frag.width - 14);
    const cy = frag.y + frag.height / 2;
    fillCircle(painter, cx, cy, 7, THEME.thumb);
    painter.fillStroke(flattenSegments(ellipseSegments(cx, cy, 6.5, 6.5)),
      authorBorder(frag) ?? THEME.thumbBorder, 1, 'butt', true);
  },
};

WIDGETS.color = {
  measure() {
    return { width: 22, height: 22 };
  },
  paint(painter, frag) {
    const swatch = safeColor(frag.element.getAttribute('value') ?? '#000000');
    fillRounded(painter, frag.x, frag.y, frag.width, frag.height, 3, swatch);
    strokeRoundedRect(painter, frag.x, frag.y, frag.width, frag.height, 3,
      THEME.buttonBorder, 1);
  },
};

/* ------------------------------------------------------------------ */
/* chrome helpers (used by widgets only)                               */
/* ------------------------------------------------------------------ */

/**
 * Button-face chrome: rounded fill, 1px outline, centered label.
 * @param {import('./paint.js').Painter} painter
 * @param {import('./layout.js').Box} frag
 * @param {string} label @param {boolean} disabled
 * @param {{measure: import('./text.js').TextMeasure}} tools
 */
function paintButtonFace(painter, frag, label, disabled, tools) {
  const face = authorBackground(frag) ??
    (disabled ? THEME.disabledFace : THEME.buttonFace);
  fillRounded(painter, frag.x, frag.y, frag.width, frag.height, 2, face);
  strokeRoundedRect(painter, frag.x, frag.y, frag.width, frag.height, 2,
    authorBorder(frag) ?? (disabled ? THEME.disabled : THEME.buttonBorder), 1);
  if (label === '') return;
  const style = frag.style;
  const metrics = tools.measure.metrics(style);
  const color = authorColor(frag) ?? (disabled ? THEME.disabled : THEME.buttonText);
  painter.paintText(label,
    frag.x + (frag.width - clipWidth(label, style, frag.width - 18, tools)) / 2,
    frag.y + frag.height / 2 + metrics.ascent - metrics.line / 2,
    style, color, frag.width - 18, frag.element);
}

/* shape helpers ----------------------------------------------------- */

/**
 * Flatten path segments (from `lib/svg/shapes.js`) into point contours.
 * @param {Array<object>} segments
 * @returns {Array<Array<{x:number, y:number}>>}
 */
function flattenSegments(segments) {
  return flattenPath(segments, { tolerance: 0.2 }).map((contour) => contour.points);
}

/**
 * Fill a segment-defined shape into the active painter surface.
 * @param {import('./paint.js').Painter} painter
 * @param {Array<object>} segments
 * @param {object|null} color
 */
function fillSegments(painter, segments, color) {
  if (!color) return;
  const contours = flattenSegments(segments).map((points) => ({ points, closed: true }));
  painter.fillContours(contours, color);
}

/** Rounded rect fill; `color` null drops the fill. */
function fillRounded(painter, x, y, width, height, radius, color) {
  if (!color || width <= 0 || height <= 0) return;
  fillSegments(painter, roundedRectSegments(x, y, width, height, radius, radius),
    color);
}

/** Rounded rect stroke, inset by half the line width. */
function strokeRoundedRect(painter, x, y, width, height, radius, color, lineWidth) {
  if (!color || width <= 0 || height <= 0) return;
  const inset = lineWidth / 2;
  const contours = flattenSegments(roundedRectSegments(
    x + inset, y + inset, width - lineWidth, height - lineWidth,
    Math.max(0, radius - inset), Math.max(0, radius - inset)));
  painter.fillStroke(contours, color, lineWidth, 'butt', true);
}

/** One filled disc. */
function fillCircle(painter, cx, cy, radius, color) {
  fillSegments(painter, ellipseSegments(cx, cy, radius - 0.5,
    radius - 0.5), color);
}

/** @param {number} value @param {number} low @param {number} high */
function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

/** @param {string|null} raw @param {number} fallback @param {number} [low] */
function number(raw, fallback, low = -Number.MAX_VALUE) {
  const value = Number(raw);
  return Number.isFinite(value) ? Math.max(low, value) : fallback;
}

/** @param {string|null} raw @param {number} fallback */
function positiveInt(raw, fallback) {
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/** @param {string} raw */
function safeColor(raw) {
  try {
    return parseColor(raw);
  } catch {
    return THEME.buttonText;
  }
}

/**
 * Author-declared `background-color`, or null when left to the theme.
 * @param {import('./layout.js').Box} frag
 */
function authorBackground(frag) {
  return frag.style.background ?? null;
}

/**
 * Author-declared `border`, only when the author actually gave one. UA
 * widget chrome (input/textarea frames) stays on the theme path.
 * @param {import('./layout.js').Box} frag
 */
function authorBorder(frag) {
  if (!frag.style.borderDeclared) return null;
  if (!frag.style.borderWidth?.some((width) => width > 0)) return null;
  return frag.style.borderColor ?? null;
}

/**
 * Author `color`, or null when the element inherits its colour. A widget must
 * fall back to theme colours (checkmark white, placeholder grey), so an
 * un-declared inherited black is not an override.
 * @param {import('./layout.js').Box} frag
 */
function authorColor(frag) {
  return frag.style.colorDeclared ? frag.style.color : null;
}

/**
 * Advance width clamped to `maxWidth`, for centering calculations.
 * @param {string} text @param {object} style @param {number} maxWidth @param {object} tools
 */
function clipWidth(text, style, maxWidth, tools) {
  return Math.min(maxWidth, tools.measure.width(text, style));
}
