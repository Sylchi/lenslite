/**
 * Pure-JS RSNA key hierarchy helpers.
 *
 * Implements the WPA2/WPA3 PMK, PMKID and PTK derivations from IEEE
 * 802.11-2016 clause 12.7:
 *
 *   PMK   = PBKDF2-HMAC-SHA1(passphrase, SSID, 4096, 256)
 *   PMKID = Truncate-128(HMAC(PMK, "PMK Name" || AA || SPA))
 *   PTK   = PRF(PMK, "Pairwise key expansion",
 *               Min(AA,SPA) || Max(AA,SPA) ||
 *               Min(ANonce,SNonce) || Max(ANonce,SNonce))
 *
 * The SHA-1 PRF is the 802.11i construction (single-byte counter, starting at
 * zero). The SHA-256 variant is the 802.11r PRF (little-endian 16-bit counter
 * starting at one, with the output length in bits). RFC 5295's chained KDF is
 * also exposed for SAE/FILS-style derivations.
 */

import { concatBytes, hexToBytes, toBytes, utf8Encode } from './bytes.js';
import { pbkdf2 } from './crypto.js';
import { hmac } from './hmac.js';

const EMPTY = new Uint8Array(0);
const PMK_LENGTH = 32;

/** @param {number} value @param {number} max @param {string} what @returns {number} */
function uint(value, max, what) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > max) {
    throw new RangeError(`rsna: ${what} out of range: ${value}`);
  }
  return number;
}

/** @param {any} value @param {number} length @param {string} what @returns {Uint8Array} */
function fixed(value, length, what) {
  const data = toBytes(value);
  if (data.length !== length) throw new RangeError(`rsna: ${what} must be ${length} bytes`);
  return data;
}

/** @param {Uint8Array} a @param {Uint8Array} b @returns {number} */
function compareBytes(a, b) {
  const length = a.length < b.length ? a.length : b.length;
  for (let i = 0; i < length; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

/** @param {string|any} label @returns {Uint8Array} */
function labelBytes(label) {
  return typeof label === 'string' ? utf8Encode(label) : toBytes(label);
}

/** @param {Uint8Array} out @param {number} offset @param {number} value @param {number} length */
function writeLE(out, offset, value, length) {
  let current = value;
  for (let i = 0; i < length; i++) {
    out[offset + i] = current & 0xff;
    current = (current - (current & 0xff)) / 256;
  }
}

/**
 * IEEE 802.11i SHA-1 PRF.
 * @param {any} key
 * @param {string|any} label
 * @param {any} context
 * @param {number} length
 * @returns {Uint8Array}
 */
export function prfSha1(key, label, context, length) {
  const size = uint(length, 0xffff, 'PRF length');
  const prefix = concatBytes(labelBytes(label), [0x00], toBytes(context));
  const secret = toBytes(key);
  const out = new Uint8Array(size);
  let offset = 0;
  for (let counter = 0; offset < size; counter++) {
    if (counter > 0xff) throw new RangeError('rsna: SHA-1 PRF output too long');
    const digest = hmac('sha1', secret, concatBytes(prefix, [counter]));
    const take = size - offset < digest.length ? size - offset : digest.length;
    out.set(digest.subarray(0, take), offset);
    offset += take;
  }
  return out;
}

/**
 * IEEE 802.11r SHA-256 PRF.
 * @param {any} key
 * @param {string|any} label
 * @param {any} context
 * @param {number} length
 * @returns {Uint8Array}
 */
export function prfSha256(key, label, context, length) {
  const size = uint(length, 0xffff, 'PRF length');
  const secret = toBytes(key);
  const labelData = labelBytes(label);
  const seed = toBytes(context);
  const out = new Uint8Array(size);
  const counter = new Uint8Array(2);
  const lengthBits = new Uint8Array(2);
  writeLE(lengthBits, 0, size * 8, 2);
  let offset = 0;
  for (let value = 1; offset < size; value++) {
    if (value > 0xffff) throw new RangeError('rsna: SHA-256 PRF output too long');
    writeLE(counter, 0, value, 2);
    const digest = hmac('sha256', secret,
      concatBytes(counter, labelData, seed, lengthBits));
    const take = size - offset < digest.length ? size - offset : digest.length;
    out.set(digest.subarray(0, take), offset);
    offset += take;
  }
  return out;
}

/**
 * RFC 5295 HMAC-SHA256 KDF, as used by SAE/FILS key derivations.
 * @param {any} secret
 * @param {string|any} label
 * @param {any} seed
 * @param {number} length
 * @returns {Uint8Array}
 */
export function kdfSha256(secret, label, seed, length) {
  const size = uint(length, 0xffff, 'KDF length');
  const key = toBytes(secret);
  const info = concatBytes(labelBytes(label), [0x00], toBytes(seed));
  const out = new Uint8Array(size);
  let block = new Uint8Array(0);
  let offset = 0;
  let iteration = 1;
  while (offset < size) {
    if (iteration > 0xff) throw new RangeError('rsna: KDF output too long');
    block = hmac('sha256', key, concatBytes(block, info, [iteration]));
    const take = size - offset < block.length ? size - offset : block.length;
    out.set(block.subarray(0, take), offset);
    offset += take;
    iteration++;
  }
  return out;
}

/**
 * Derive the 256-bit PMK from a WPA passphrase and SSID. A 64-hex-character
 * input is accepted as an already-derived PSK.
 * @param {string|any} passphrase
 * @param {string|any} ssid
 * @returns {Uint8Array}
 */
export function derivePmk(passphrase, ssid) {
  const text = typeof passphrase === 'string' ? passphrase : null;
  if (text != null && /^[0-9a-fA-F]{64}$/.test(text)) return hexToBytes(text);
  const password = typeof passphrase === 'string' ? utf8Encode(passphrase) : toBytes(passphrase);
  if (password.length < 8 || password.length > 63) {
    throw new RangeError('rsna: passphrase must be 8..63 bytes (or 64 hex characters)');
  }
  const salt = typeof ssid === 'string' ? utf8Encode(ssid) : toBytes(ssid);
  if (salt.length === 0 || salt.length > 32) {
    throw new RangeError('rsna: SSID must be 1..32 bytes');
  }
  return pbkdf2('sha1', password, salt, 4096, PMK_LENGTH);
}

/**
 * PMKID derivation.
 * @param {any} pmk
 * @param {any} authenticatorAddress
 * @param {any} supplicantAddress
 * @param {{sha256?:boolean}} [options]
 * @returns {Uint8Array} 16-byte PMKID
 */
export function derivePmkid(pmk, authenticatorAddress, supplicantAddress, options = {}) {
  const aa = fixed(authenticatorAddress, 6, 'authenticator address');
  const spa = fixed(supplicantAddress, 6, 'supplicant address');
  const digest = hmac(options.sha256 ? 'sha256' : 'sha1', toBytes(pmk),
    concatBytes(utf8Encode('PMK Name'), aa, spa));
  return digest.subarray(0, 16);
}

/**
 * Derive the pairwise transient key and split it into KCK, KEK and TK.
 *
 * @param {object} options
 * @param {any} options.pmk
 * @param {any} options.anonce
 * @param {any} options.snonce
 * @param {any} options.apAddress
 * @param {any} options.staAddress
 * @param {number} [options.kckLength]
 * @param {number} [options.kekLength]
 * @param {number} [options.tkLength]
 * @param {'sha1'|'sha256'} [options.kdf]
 * @param {string} [options.label]
 * @returns {{ptk:Uint8Array, kck:Uint8Array, kek:Uint8Array, tk:Uint8Array}}
 */
export function derivePtk(options = {}) {
  const pmk = toBytes(options.pmk);
  if (pmk.length < 16) throw new RangeError('rsna: PMK is too short');
  const anonce = fixed(options.anonce, 32, 'ANonce');
  const snonce = fixed(options.snonce, 32, 'SNonce');
  const ap = fixed(options.apAddress, 6, 'AP address');
  const sta = fixed(options.staAddress, 6, 'station address');
  const kckLength = uint(options.kckLength == null ? 16 : options.kckLength, 0xffff, 'KCK length');
  const kekLength = uint(options.kekLength == null ? 16 : options.kekLength, 0xffff, 'KEK length');
  const tkLength = uint(options.tkLength == null ? 16 : options.tkLength, 0xffff, 'TK length');
  const length = kckLength + kekLength + tkLength;
  const label = options.label || 'Pairwise key expansion';

  const firstAddress = compareBytes(ap, sta) < 0 ? ap : sta;
  const secondAddress = compareBytes(ap, sta) < 0 ? sta : ap;
  const firstNonce = compareBytes(anonce, snonce) < 0 ? anonce : snonce;
  const secondNonce = compareBytes(anonce, snonce) < 0 ? snonce : anonce;
  const context = concatBytes(firstAddress, secondAddress, firstNonce, secondNonce);

  const ptk = options.kdf === 'sha256'
    ? prfSha256(pmk, label, context, length)
    : prfSha1(pmk, label, context, length);
  return {
    ptk,
    kck: ptk.subarray(0, kckLength),
    kek: ptk.subarray(kckLength, kckLength + kekLength),
    tk: ptk.subarray(kckLength + kekLength, length),
  };
}

/**
 * Split an existing PTK into KCK/KEK/TK without deriving it again.
 * @param {any} ptk
 * @param {object} [options]
 * @returns {{ptk:Uint8Array, kck:Uint8Array, kek:Uint8Array, tk:Uint8Array}}
 */
export function splitPtk(ptk, options = {}) {
  const data = toBytes(ptk);
  const kckLength = uint(options.kckLength == null ? 16 : options.kckLength, data.length, 'KCK length');
  const kekLength = uint(options.kekLength == null ? 16 : options.kekLength, data.length, 'KEK length');
  if (kckLength + kekLength > data.length) {
    throw new RangeError('rsna: PTK is shorter than KCK + KEK');
  }
  return {
    ptk: data,
    kck: data.subarray(0, kckLength),
    kek: data.subarray(kckLength, kckLength + kekLength),
    tk: data.subarray(kckLength + kekLength),
  };
}

export { EMPTY };
