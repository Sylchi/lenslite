/**
 * Contact formats and protocols.
 *
 * Pure codecs and protocol models for the ways contacts are stored and moved:
 * vCard/jCard/MECARD (`vcard.js`), LDIF (`ldif.js`), SIM `EF_ADN` (`sim.js`),
 * OBEX framing (`obex.js`), Bluetooth PBAP (`pbap.js`) and CardDAV
 * (`carddav.js`). None of them touch the filesystem or the network on import;
 * CardDAV takes an injected `request()` and PBAP works on packet objects.
 *
 * ```js
 * import { parseVCard, contactToVCard, SimPhonebook } from './lib/contacts/index.js';
 * ```
 */

export * from './vcard.js';
export * from './ldif.js';
export * from './sim.js';
export * from './obex.js';
export * from './pbap.js';
export * from './carddav.js';
