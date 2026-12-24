/**
 * Android resource and manifest XML helpers.
 *
 * The generic parser moved to `lib/stdlib/xml.js` so non-Android consumers
 * (WebDAV, CardDAV, SOAP) can use it without depending on the APK tooling.
 * This module keeps the historical import path and the Android colour parser.
 */

export {
  XmlError, attribute, namespacedAttribute, parseXml, textContent, walkXml,
} from '../stdlib/xml.js';

/**
 * Parse an Android `#rgb`, `#argb`, `#rrggbb` or `#aarrggbb` colour into the
 * packed ARGB integer aapt stores in a resource value.
 *
 * @param {string} hex colour digits without the leading `#`
 * @param {new (message: string) => Error} [ErrorType]
 * @returns {number}
 */
export function parseAndroidColor(hex, ErrorType = Error) {
  const digits = String(hex);
  if (!/^[0-9a-fA-F]+$/.test(digits)) throw new ErrorType(`invalid color "#${digits}"`);
  let argb;
  if (digits.length === 3) {
    argb = 0xff000000 |
      (Number.parseInt(digits[0] + digits[0], 16) << 16) |
      (Number.parseInt(digits[1] + digits[1], 16) << 8) |
      Number.parseInt(digits[2] + digits[2], 16);
  } else if (digits.length === 4) {
    argb = (Number.parseInt(digits[0] + digits[0], 16) << 24) |
      (Number.parseInt(digits[1] + digits[1], 16) << 16) |
      (Number.parseInt(digits[2] + digits[2], 16) << 8) |
      Number.parseInt(digits[3] + digits[3], 16);
  } else if (digits.length === 6) {
    argb = 0xff000000 | Number.parseInt(digits, 16);
  } else if (digits.length === 8) {
    argb = Number.parseInt(digits, 16);
  } else {
    throw new ErrorType(`invalid color "#${digits}"`);
  }
  return argb >>> 0;
}
