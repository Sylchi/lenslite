/**
 * Telephone numbers and subscriber identities.
 *
 * E.164 numbers, IMSI/PLMN, ICCID and IMEI/IMEISV are small, deterministic
 * formats. This module validates their check digits (Luhn), splits the fields
 * that have fixed positions, and consults the curated MCC/MNC tables for
 * country and operator names. Nothing here guesses a region for a national
 * number: E.164 input needs a `+` (or an explicit `assumeInternational`).
 */

import { RadioFormatError } from '../errors.js';
import {
  formatPlmn,
  inferMncLength,
  lookupMcc,
  lookupMnc,
  mncCandidates,
  parsePlmn,
} from './plmn.js';
import { splitCallingCode } from './calling-codes.js';

export {
  formatPlmn,
  inferMncLength,
  lookupMcc,
  lookupMnc,
  mncCandidates,
  parsePlmn,
} from './plmn.js';

/** Maximum digits in an E.164 number, including the country code. */
export const E164_MAX_DIGITS = 15;
/** Maximum digits in an IMSI (3GPP TS 23.003). */
export const IMSI_MAX_DIGITS = 15;
/** ICCID length range used by UICC profiles (up to 22 digits). */
export const ICCID_MAX_DIGITS = 22;
export const ICCID_MIN_DIGITS = 7;
/** IMEI is 15 digits; IMEISV adds a two-digit software version. */
export const IMEI_DIGITS = 15;
export const IMEISV_DIGITS = 16;

/**
 * Strip the punctuation people put in phone numbers. Returns whether the
 * input was explicitly international (`+` or a leading `00`).
 *
 * @param {string} input
 * @returns {{digits: string, international: boolean}}
 */
export function normalizePhoneDigits(input) {
  let text = String(input).trim();
  let international = false;
  if (text.startsWith('+')) {
    international = true;
    text = text.slice(1);
  } else if (text.startsWith('00')) {
    international = true;
    text = text.slice(2);
  }
  text = text.replace(/[\s().\-\u2010-\u2015]/g, '');
  if (!text) throw new RadioFormatError('phone number is empty', { field: 'number' });
  if (!/^[0-9]+$/.test(text)) {
    throw new RadioFormatError('phone number must contain only digits', { field: 'number', value: input });
  }
  return { digits: text, international };
}

/**
 * Validate and canonicalise an E.164 number as `+<digits>`.
 *
 * @param {string} input
 * @param {{assumeInternational?: boolean}} [options]
 * @returns {string}
 */
export function normalizeE164(input, options = {}) {
  const { digits, international } = normalizePhoneDigits(input);
  if (!international && options.assumeInternational !== true) {
    throw new RadioFormatError('E.164 input needs "+" or a leading "00"', { field: 'number', value: input });
  }
  if (digits.length > E164_MAX_DIGITS) {
    throw new RadioFormatError(`E.164 allows at most ${E164_MAX_DIGITS} digits`, {
      field: 'number',
      value: input,
    });
  }
  if (digits.startsWith('0')) {
    throw new RadioFormatError('an E.164 country code cannot start with 0', {
      field: 'number',
      value: input,
    });
  }
  return `+${digits}`;
}

/**
 * Parse an E.164 number into its calling code and national significant number.
 *
 * @param {string} input
 * @param {{assumeInternational?: boolean}} [options]
 * @returns {{e164: string, digits: string, countryCode: string, nationalNumber: string, iso: string, country: string}}
 */
export function parseE164(input, options = {}) {
  const e164 = normalizeE164(input, options);
  const digits = e164.slice(1);
  const split = splitCallingCode(digits);
  if (!split) {
    throw new RadioFormatError('unknown or incomplete E.164 calling code', {
      field: 'number',
      value: input,
    });
  }
  if (!split.nationalNumber) {
    throw new RadioFormatError('E.164 number has no national significant number', {
      field: 'number',
      value: input,
    });
  }
  return {
    e164,
    digits,
    countryCode: split.code,
    nationalNumber: split.nationalNumber,
    iso: split.iso,
    country: split.country,
  };
}

/**
 * Build an E.164 string from a calling code and national number.
 * @param {string|number} countryCode
 * @param {string|number} nationalNumber
 * @returns {string}
 */
export function formatE164(countryCode, nationalNumber) {
  const cc = digitsOnly(String(countryCode).replace(/^\+/, ''), 'countryCode');
  const nsn = digitsOnly(String(nationalNumber), 'nationalNumber');
  if (cc.length > 3) throw new RadioFormatError('calling code is longer than three digits', { field: 'countryCode' });
  if (!nsn) throw new RadioFormatError('national number is empty', { field: 'nationalNumber' });
  if (cc.length + nsn.length > E164_MAX_DIGITS) {
    throw new RadioFormatError(`E.164 allows at most ${E164_MAX_DIGITS} digits`, { field: 'number' });
  }
  if (!splitCallingCode(cc + nsn)) {
    throw new RadioFormatError('unknown calling code', { field: 'countryCode', value: countryCode });
  }
  return `+${cc}${nsn}`;
}

/**
 * `true` when `input` is a syntactically valid E.164 number.
 * @param {string} input
 * @param {{assumeInternational?: boolean}} [options]
 * @returns {boolean}
 */
export function isE164(input, options = {}) {
  try {
    parseE164(input, options);
    return true;
  } catch {
    return false;
  }
}

/**
 * Sum the digits of a Luhn payload. The rightmost digit is never doubled.
 * @param {string|number} input
 * @returns {number}
 */
export function luhnSum(input) {
  const text = digitsOnly(String(input), 'number');
  let sum = 0;
  let double = false;
  for (let i = text.length - 1; i >= 0; i--) {
    let digit = text.charCodeAt(i) - 48;
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum;
}

/**
 * Compute the Luhn check digit for a payload (the payload is everything
 * before the check digit).
 * @param {string|number} payload
 * @returns {number}
 */
export function luhnCheckDigit(payload) {
  const text = digitsOnly(String(payload), 'payload');
  let sum = 0;
  let double = true;
  for (let i = text.length - 1; i >= 0; i--) {
    let digit = text.charCodeAt(i) - 48;
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return (10 - (sum % 10)) % 10;
}

/**
 * `true` when a complete digit string passes the Luhn check.
 * @param {string|number} input
 * @returns {boolean}
 */
export function luhnValid(input) {
  return luhnSum(input) % 10 === 0;
}

/**
 * Append the Luhn check digit to a payload.
 * @param {string|number} payload
 * @returns {string}
 */
export function withLuhnCheckDigit(payload) {
  const text = digitsOnly(String(payload), 'payload');
  return text + String(luhnCheckDigit(text));
}

/**
 * Parse an IMSI (3GPP TS 23.003): MCC + MNC + MSIN.
 *
 * @param {string|number} input
 * @param {{mncLength?: 2|3}} [options]
 * @returns {{imsi: string, digits: string, mcc: string, mnc: string, mncLength: number, msin: string, plmn: string, country: any, operator: any}}
 */
export function parseImsi(input, options = {}) {
  const digits = digitsOnly(String(input).replace(/[\s-]/g, ''), 'imsi');
  if (digits.length < 6 || digits.length > IMSI_MAX_DIGITS) {
    throw new RadioFormatError(`IMSI must be 6 to ${IMSI_MAX_DIGITS} digits`, { field: 'imsi', value: input });
  }
  const mcc = digits.slice(0, 3);
  const rest = digits.slice(3);
  let mncLength = options.mncLength;
  if (mncLength === undefined) {
    mncLength = inferMncLength(mcc, rest, 2);
  }
  if (mncLength !== 2 && mncLength !== 3) {
    throw new RadioFormatError('IMSI MNC length must be 2 or 3', { field: 'mncLength', value: mncLength });
  }
  if (rest.length <= mncLength) {
    throw new RadioFormatError('IMSI has no MSIN after the MNC', { field: 'imsi', value: input });
  }
  const mnc = rest.slice(0, mncLength);
  const msin = rest.slice(mncLength);
  return {
    imsi: digits,
    digits,
    mcc,
    mnc,
    mncLength,
    msin,
    plmn: formatPlmn(mcc, mnc),
    country: lookupMcc(mcc),
    operator: lookupMnc(mcc, mnc),
  };
}

/**
 * Build an IMSI from its parts.
 * @param {{mcc: string|number, mnc: string|number, msin: string|number}} parts
 * @returns {string}
 */
export function formatImsi(parts) {
  const mcc = digitsOnly(String(parts.mcc), 'mcc');
  const mnc = digitsOnly(String(parts.mnc), 'mnc');
  const msin = digitsOnly(String(parts.msin), 'msin');
  if (mcc.length !== 3) throw new RadioFormatError('MCC must be three digits', { field: 'mcc', value: parts.mcc });
  if (mnc.length !== 2 && mnc.length !== 3) {
    throw new RadioFormatError('MNC must be two or three digits', { field: 'mnc', value: parts.mnc });
  }
  if (!msin) throw new RadioFormatError('MSIN is empty', { field: 'msin' });
  if (mcc.length + mnc.length + msin.length > IMSI_MAX_DIGITS) {
    throw new RadioFormatError(`IMSI allows at most ${IMSI_MAX_DIGITS} digits`, { field: 'imsi' });
  }
  return `${mcc}${mnc}${msin}`;
}

/**
 * Parse an ICCID. The last digit is a Luhn check digit, and `valid` reports
 * the result without rejecting the value.
 *
 * @param {string|number} input
 * @returns {{iccid: string, digits: string, mii: string, checkDigit: string, valid: boolean}}
 */
export function parseIccid(input) {
  const digits = digitsOnly(String(input).replace(/[\s-]/g, ''), 'iccid');
  if (digits.length < ICCID_MIN_DIGITS || digits.length > ICCID_MAX_DIGITS) {
    throw new RadioFormatError(`ICCID must be ${ICCID_MIN_DIGITS} to ${ICCID_MAX_DIGITS} digits`, {
      field: 'iccid',
      value: input,
    });
  }
  return {
    iccid: digits,
    digits,
    mii: digits.slice(0, 2),
    checkDigit: digits.slice(-1),
    valid: luhnValid(digits),
  };
}

/**
 * Compute an ICCID check digit from the payload before it.
 * @param {string|number} payload
 * @returns {number}
 */
export function iccidCheckDigit(payload) {
  return luhnCheckDigit(payload);
}

/**
 * Parse a 15-digit IMEI. `valid` reports the Luhn result; a wrong check digit
 * is data, not a parse failure, so callers can decide how strict to be.
 *
 * @param {string|number} input
 * @returns {{imei: string, digits: string, tac: string, serial: string, checkDigit: string, valid: boolean}}
 */
export function parseImei(input) {
  const digits = digitsOnly(String(input).replace(/[\s-]/g, ''), 'imei');
  if (digits.length !== IMEI_DIGITS) {
    throw new RadioFormatError(`IMEI must be exactly ${IMEI_DIGITS} digits`, { field: 'imei', value: input });
  }
  return {
    imei: digits,
    digits,
    tac: digits.slice(0, 8),
    serial: digits.slice(8, 14),
    checkDigit: digits.slice(14),
    valid: luhnValid(digits),
  };
}

/**
 * Compute the IMEI check digit from the 14-digit TAC+serial payload.
 * @param {string|number} payload
 * @returns {number}
 */
export function imeiCheckDigit(payload) {
  const text = digitsOnly(String(payload), 'imei payload');
  if (text.length !== 14) {
    throw new RadioFormatError('IMEI check digit input must be 14 digits', {
      field: 'imei',
      value: payload,
    });
  }
  return luhnCheckDigit(text);
}

/**
 * Parse a 16-digit IMEISV (TAC + serial + two-digit software version). There
 * is no check digit in an IMEISV.
 *
 * @param {string|number} input
 * @returns {{imeisv: string, digits: string, tac: string, serial: string, svn: string}}
 */
export function parseImeisv(input) {
  const digits = digitsOnly(String(input).replace(/[\s-]/g, ''), 'imeisv');
  if (digits.length !== IMEISV_DIGITS) {
    throw new RadioFormatError(`IMEISV must be exactly ${IMEISV_DIGITS} digits`, {
      field: 'imeisv',
      value: input,
    });
  }
  return {
    imeisv: digits,
    digits,
    tac: digits.slice(0, 8),
    serial: digits.slice(8, 14),
    svn: digits.slice(14, 16),
  };
}

/**
 * Build an IMEI from a TAC and serial, appending the Luhn check digit.
 * @param {string|number} tac
 * @param {string|number} serial
 * @returns {string}
 */
export function formatImei(tac, serial) {
  const t = digitsOnly(String(tac), 'tac');
  const s = digitsOnly(String(serial), 'serial');
  if (t.length !== 8) throw new RadioFormatError('TAC must be eight digits', { field: 'tac', value: tac });
  if (s.length !== 6) throw new RadioFormatError('IMEI serial must be six digits', { field: 'serial', value: serial });
  return withLuhnCheckDigit(t + s);
}

/**
 * @param {string} text
 * @param {string} field
 * @returns {string}
 */
function digitsOnly(text, field) {
  if (!text) throw new RadioFormatError(`${field} is empty`, { field });
  if (!/^[0-9]+$/.test(text)) {
    throw new RadioFormatError(`${field} must contain only digits`, { field, value: text });
  }
  return text;
}
