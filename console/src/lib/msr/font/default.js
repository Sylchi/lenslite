/**
 * Default font collection for rendered documents.
 *
 * Font bytes are data, so the collection is built from the owned filesystem on
 * first use. Nothing reads a font during CLI startup, and a caller can always
 * supply its own collection. Missing font files leave the collection empty;
 * layout then fails loudly at the first glyph that needs one.
 */

import { Font } from './index.js';
import { FontCollection } from '../svg/index.js';
import { capabilities } from '../platform/capabilities.js';

const FACES = [
  {
    file: 'inter-latin-400-normal.woff',
    options: { family: 'Inter', generic: ['sans-serif'], weight: 400 },
  },
  {
    file: 'inter-latin-700-normal.woff',
    options: { family: 'Inter', generic: ['sans-serif'], weight: 700 },
  },
];

/** @type {FontCollection|null} */
let cached = null;

/**
 * @param {{fonts?:FontCollection, fs?:any, reload?:boolean}} [options]
 * @returns {FontCollection}
 */
export function defaultFonts(options = {}) {
  if (options.fonts) return options.fonts;
  if (cached && !options.reload) return cached;

  const fonts = new FontCollection();
  const fs = options.fs || capabilities().fs ||
    (globalThis.capabilities && globalThis.capabilities.fs) || null;
  if (fs && typeof fs.readFileSync === 'function') {
    for (const face of FACES) {
      try {
        const bytes = fs.readFileSync(`assets/fonts/${face.file}`);
        if (bytes && bytes.length) fonts.add(new Font(bytes), face.options);
      } catch {
        // Font files are optional data. Layout reports a missing face if one
        // is actually needed.
      }
    }
  }
  if (!options.reload) cached = fonts;
  return fonts;
}
