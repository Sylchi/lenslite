/**
 * Identity, spectrum and voice helpers.
 *
 * Pure JavaScript for the deterministic parts of telecom and radio: telephone
 * numbers and subscriber identities (`identity.js`, `plmn.js`,
 * `calling-codes.js`), cellular channel numbers and band plans
 * (`cellular.js`), Wi-Fi and Bluetooth channel plans (`wifi.js`,
 * `bluetooth.js`), and voice codec/DTMF constants (`voice.js`).
 *
 * There is no PHY, RF, timing or DSP simulation here. Malformed identifiers
 * and out-of-band channels throw a typed error from `errors.ms`.
 *
 * ```js
 * import { parseImsi, earfcnToFrequency, wifiChannelToFrequency } from './lib/radio/index.js';
 * ```
 */

export { RadioError, RadioFormatError, RadioRangeError, RadioUnsupportedError } from '../errors.js';
export * from './plmn.js';
export * from './calling-codes.js';
export * from './identity.js';
export * from './cellular.js';
export * from './wifi.js';
export * from './bluetooth.js';
export * from './voice.js';
