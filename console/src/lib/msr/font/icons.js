/**
 * Named icon access for an icon font.
 *
 * Tabler ships its icon names in the CSS classes rather than in the font's
 * `post` table, so the repository stores a small codepoint manifest next to
 * the font. This helper turns `(font, manifest, name)` into a glyph id or SVG
 * path and fails loudly for unknown names.
 */

import { FontError } from './sfnt.js';

/**
 * @param {string|object} input JSON text or an already-parsed manifest
 * @returns {{name?:string, version?:string, license?:string, source?:string,
 *            count?:number, icons:Record<string, number>}}
 */
export function parseIconManifest(input) {
  let manifest;
  if (typeof input === 'string') {
    try {
      manifest = JSON.parse(input);
    } catch (error) {
      throw new FontError(`icon manifest is not valid JSON: ${error.message}`);
    }
  } else {
    manifest = input;
  }
  if (!manifest || typeof manifest !== 'object' || !manifest.icons ||
      typeof manifest.icons !== 'object' || Array.isArray(manifest.icons)) {
    throw new FontError('icon manifest must contain an "icons" object');
  }
  for (const [name, codePoint] of Object.entries(manifest.icons)) {
    if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
      throw new FontError(`icon "${name}" has an invalid codepoint`);
    }
  }
  return manifest;
}

export class IconSet {
  /**
   * @param {import('./index.js').Font} font
   * @param {string|object} manifest
   */
  constructor(font, manifest) {
    this.font = font;
    this.manifest = parseIconManifest(manifest);
  }

  /** @param {string} name */
  has(name) {
    return Object.prototype.hasOwnProperty.call(this.manifest.icons, name);
  }

  /** @param {string} name */
  codePoint(name) {
    if (!this.has(name)) throw new FontError(`unknown icon "${name}"`);
    return this.manifest.icons[name];
  }

  /** @param {string} name */
  glyph(name) {
    const glyph = this.font.glyphForCodePoint(this.codePoint(name));
    if (!glyph) throw new FontError(`icon "${name}" has no glyph in this font`);
    return glyph;
  }

  /**
   * @param {string} name
   * @param {object} [options]
   */
  path(name, options = {}) {
    return this.font.path(this.glyph(name), options);
  }

  /** @returns {string[]} */
  names() {
    return Object.keys(this.manifest.icons);
  }
}
