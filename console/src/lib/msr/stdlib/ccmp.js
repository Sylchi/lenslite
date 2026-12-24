/**
 * Pure-JS CCMP and GCMP frame protection (IEEE 802.11-2016 clause 12.5).
 *
 * CCMP is AES-CCM with an 8-byte MIC, a 13-byte nonce and an 8-byte header
 * carrying the 48-bit packet number. GCMP is AES-GCM with a 16-byte MIC and a
 * 12-byte nonce. Both use the same 8-byte header and the same AAD construction
 * from the MAC header.
 *
 * The helpers here protect the frame body only: a caller builds the 802.11 MAC
 * header with `ieee80211.js`, then uses the returned `data` as the bytes that
 * follow that header.
 */

import { aesEncryptBlock, aesGcmDecrypt, aesGcmEncrypt } from './aes.js';
import { concatBytes, toBytes } from './bytes.js';

export const CCMP_HEADER_SIZE = 8;
export const CCMP_MIC_SIZE = 8;
export const CCMP_NONCE_SIZE = 13;
export const CCMP_KEY_SIZE = 16;

export const GCMP_MIC_SIZE = 16;
export const GCMP_NONCE_SIZE = 12;

const PN_MAX = (1n << 48n) - 1n;
const ZERO6 = new Uint8Array(6);

/** @param {number} value @param {number} max @param {string} what @returns {number} */
function uint(value, max, what) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > max) {
    throw new RangeError(`ccmp: ${what} out of range: ${value}`);
  }
  return number;
}

/** @param {any} value @param {number} length @param {string} what @returns {Uint8Array} */
function fixed(value, length, what) {
  const data = toBytes(value);
  if (data.length !== length) throw new RangeError(`ccmp: ${what} must be ${length} bytes`);
  return data;
}

/** @param {any} value @returns {bigint} */
function packetNumber(value) {
  if (typeof value === 'bigint') {
    if (value < 0n || value > PN_MAX) throw new RangeError(`ccmp: PN out of range: ${value}`);
    return value;
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new RangeError(`ccmp: PN out of range: ${value}`);
  }
  const big = BigInt(number);
  if (big > PN_MAX) throw new RangeError(`ccmp: PN out of range: ${value}`);
  return big;
}

/** @param {bigint} pn @param {number} offset @returns {number} */
function pnByte(pn, offset) {
  return Number((pn >> BigInt(offset * 8)) & 0xffn);
}

/**
 * Encode the 8-byte CCMP/GCMP header.
 * @param {object} [fields]
 * @returns {Uint8Array}
 */
export function encodeCcmpHeader(fields = {}) {
  const pn = packetNumber(fields.pn == null ? 0 : fields.pn);
  const keyId = uint(fields.keyId == null ? 0 : fields.keyId, 0x3, 'key id');
  const extIv = fields.extIv !== false;
  const out = new Uint8Array(CCMP_HEADER_SIZE);
  out[0] = pnByte(pn, 0);
  out[1] = pnByte(pn, 1);
  out[2] = 0;
  out[3] = ((keyId << 6) | (extIv ? 0x20 : 0)) & 0xff;
  out[4] = pnByte(pn, 2);
  out[5] = pnByte(pn, 3);
  out[6] = pnByte(pn, 4);
  out[7] = pnByte(pn, 5);
  return out;
}

/**
 * Decode the 8-byte CCMP/GCMP header.
 * @param {any} input
 * @returns {{pn:bigint, keyId:number, extIv:boolean, reserved:number}}
 */
export function decodeCcmpHeader(input) {
  const data = toBytes(input);
  if (data.length < CCMP_HEADER_SIZE) throw new RangeError('ccmp: header is truncated');
  const pn = BigInt(data[0]) | (BigInt(data[1]) << 8n) |
    (BigInt(data[4]) << 16n) | (BigInt(data[5]) << 24n) |
    (BigInt(data[6]) << 32n) | (BigInt(data[7]) << 40n);
  return {
    pn,
    keyId: (data[3] >>> 6) & 0x3,
    extIv: (data[3] & 0x20) !== 0,
    reserved: data[3] & 0x1f,
  };
}

/**
 * CCMP nonce: priority || A2 || PN5..PN0.
 * @param {object} options
 * @returns {Uint8Array}
 */
export function buildCcmpNonce(options = {}) {
  const priority = uint(options.priority == null ? 0 : options.priority, 0xf, 'priority');
  const address = options.address == null ? ZERO6 : fixed(options.address, 6, 'address 2');
  const pn = packetNumber(options.pn == null ? 0 : options.pn);
  const out = new Uint8Array(CCMP_NONCE_SIZE);
  out[0] = priority & 0xf;
  out.set(address, 1);
  for (let i = 0; i < 6; i++) out[7 + i] = pnByte(pn, 5 - i);
  return out;
}

/**
 * GCMP nonce: A2 || PN5..PN0.
 * @param {object} options
 * @returns {Uint8Array}
 */
export function buildGcmpNonce(options = {}) {
  const address = options.address == null ? ZERO6 : fixed(options.address, 6, 'address 2');
  const pn = packetNumber(options.pn == null ? 0 : options.pn);
  const out = new Uint8Array(GCMP_NONCE_SIZE);
  out.set(address, 0);
  for (let i = 0; i < 6; i++) out[6 + i] = pnByte(pn, 5 - i);
  return out;
}

/**
 * Additional authentication data for a protected data frame.
 * @param {object} options
 * @returns {Uint8Array}
 */
export function buildCcmpAad(options = {}) {
  const frameControl = uint(options.frameControl == null ? 0 : options.frameControl, 0xffff, 'frame control');
  const sequenceControl = uint(options.sequenceControl == null ? 0 : options.sequenceControl, 0xffff, 'sequence control');
  const out = new Uint8Array(options.addr4 == null ? 22 : 28);
  const masked = frameControl & 0x07ff;
  out[0] = masked & 0xff;
  out[1] = (masked >>> 8) & 0xff;
  out.set(fixed(options.addr1 == null ? ZERO6 : options.addr1, 6, 'address 1'), 2);
  out.set(fixed(options.addr2 == null ? ZERO6 : options.addr2, 6, 'address 2'), 8);
  out.set(fixed(options.addr3 == null ? ZERO6 : options.addr3, 6, 'address 3'), 14);
  out[20] = sequenceControl & 0x0f;
  out[21] = 0;
  if (options.addr4 != null) out.set(fixed(options.addr4, 6, 'address 4'), 22);
  return out;
}

/** @param {Uint8Array} block @param {Uint8Array} source @param {number} offset @returns {Uint8Array} */
function xorBlock(block, source, offset) {
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    out[i] = block[i] ^ (offset + i < source.length ? source[offset + i] : 0);
  }
  return out;
}

/** @param {Uint8Array} aad @returns {Uint8Array} */
function encodeCcmAad(aad) {
  if (aad.length === 0) return new Uint8Array(0);
  const header = aad.length < 0xff00 ? 2 : 6;
  const padded = new Uint8Array(((header + aad.length + 15) >> 4) << 4);
  if (header === 2) {
    padded[0] = (aad.length >>> 8) & 0xff;
    padded[1] = aad.length & 0xff;
  } else {
    padded[0] = 0xff;
    padded[1] = 0xfe;
    padded[2] = (aad.length >>> 24) & 0xff;
    padded[3] = (aad.length >>> 16) & 0xff;
    padded[4] = (aad.length >>> 8) & 0xff;
    padded[5] = aad.length & 0xff;
  }
  padded.set(aad, header);
  return padded;
}

/**
 * AES-CCM encryption with a 13-byte nonce (L = 2). `micLength` is 8 for CCMP.
 * @param {any} key
 * @param {any} nonce
 * @param {any} aad
 * @param {any} plaintext
 * @param {number} [micLength]
 * @returns {{ciphertext:Uint8Array, mic:Uint8Array}}
 */
export function ccmEncrypt(key, nonce, aad, plaintext, micLength = 8) {
  const nonceBytes = fixed(nonce, 13, 'CCM nonce');
  const aadBytes = toBytes(aad);
  const data = toBytes(plaintext);
  const micSize = uint(micLength, 16, 'MIC length');
  if ((micSize & 1) !== 0 || micSize < 4) throw new RangeError('ccmp: CCM MIC length must be even and >= 4');
  if (data.length > 0xffff) throw new RangeError('ccmp: CCM payload exceeds 65535 bytes');
  const keyBytes = toBytes(key);

  const b0 = new Uint8Array(16);
  b0[0] = (aadBytes.length ? 0x40 : 0) | (((micSize - 2) / 2) << 3) | 0x01;
  b0.set(nonceBytes, 1);
  b0[14] = (data.length >>> 8) & 0xff;
  b0[15] = data.length & 0xff;
  let mac = aesEncryptBlock(keyBytes, b0);

  const aadEncoded = encodeCcmAad(aadBytes);
  for (let offset = 0; offset < aadEncoded.length; offset += 16) {
    mac = aesEncryptBlock(keyBytes, xorBlock(mac, aadEncoded, offset));
  }
  const paddedText = new Uint8Array(((data.length + 15) >> 4) << 4);
  paddedText.set(data);
  for (let offset = 0; offset < paddedText.length; offset += 16) {
    mac = aesEncryptBlock(keyBytes, xorBlock(mac, paddedText, offset));
  }

  const counter = new Uint8Array(16);
  counter[0] = 0x01;
  counter.set(nonceBytes, 1);
  counter[14] = 0;
  counter[15] = 0;
  const s0 = aesEncryptBlock(keyBytes, counter);
  const mic = new Uint8Array(micSize);
  for (let i = 0; i < micSize; i++) mic[i] = mac[i] ^ s0[i];

  const ciphertext = new Uint8Array(data.length);
  for (let offset = 0, block = 1; offset < data.length; offset += 16, block++) {
    counter[14] = (block >>> 8) & 0xff;
    counter[15] = block & 0xff;
    const stream = aesEncryptBlock(keyBytes, counter);
    const take = data.length - offset < 16 ? data.length - offset : 16;
    for (let i = 0; i < take; i++) ciphertext[offset + i] = data[offset + i] ^ stream[i];
  }
  return { ciphertext, mic };
}

/**
 * AES-CCM decryption. Throws when the MIC does not verify.
 * @param {any} key
 * @param {any} nonce
 * @param {any} aad
 * @param {any} ciphertext
 * @param {any} mic
 * @param {number} [micLength]
 * @returns {Uint8Array}
 */
export function ccmDecrypt(key, nonce, aad, ciphertext, mic, micLength = 8) {
  const nonceBytes = fixed(nonce, 13, 'CCM nonce');
  const aadBytes = toBytes(aad);
  const data = toBytes(ciphertext);
  const expected = toBytes(mic);
  const micSize = uint(micLength, 16, 'MIC length');
  if (expected.length !== micSize) throw new RangeError('ccmp: MIC length mismatch');
  if (data.length > 0xffff) throw new RangeError('ccmp: CCM payload exceeds 65535 bytes');
  const keyBytes = toBytes(key);

  const counter = new Uint8Array(16);
  counter[0] = 0x01;
  counter.set(nonceBytes, 1);
  const plaintext = new Uint8Array(data.length);
  for (let offset = 0, block = 1; offset < data.length; offset += 16, block++) {
    counter[14] = (block >>> 8) & 0xff;
    counter[15] = block & 0xff;
    const stream = aesEncryptBlock(keyBytes, counter);
    const take = data.length - offset < 16 ? data.length - offset : 16;
    for (let i = 0; i < take; i++) plaintext[offset + i] = data[offset + i] ^ stream[i];
  }

  const b0 = new Uint8Array(16);
  b0[0] = (aadBytes.length ? 0x40 : 0) | (((micSize - 2) / 2) << 3) | 0x01;
  b0.set(nonceBytes, 1);
  b0[14] = (plaintext.length >>> 8) & 0xff;
  b0[15] = plaintext.length & 0xff;
  let mac = aesEncryptBlock(keyBytes, b0);
  const aadEncoded = encodeCcmAad(aadBytes);
  for (let offset = 0; offset < aadEncoded.length; offset += 16) {
    mac = aesEncryptBlock(keyBytes, xorBlock(mac, aadEncoded, offset));
  }
  const paddedText = new Uint8Array(((plaintext.length + 15) >> 4) << 4);
  paddedText.set(plaintext);
  for (let offset = 0; offset < paddedText.length; offset += 16) {
    mac = aesEncryptBlock(keyBytes, xorBlock(mac, paddedText, offset));
  }
  counter[14] = 0;
  counter[15] = 0;
  const s0 = aesEncryptBlock(keyBytes, counter);
  let different = 0;
  for (let i = 0; i < micSize; i++) different |= (mac[i] ^ s0[i] ^ expected[i]);
  if (different !== 0) throw new Error('ccmp: MIC verification failed');
  return plaintext;
}

/**
 * Protect a frame body with CCMP.
 * @param {object} options
 * @returns {{header:Uint8Array, ciphertext:Uint8Array, mic:Uint8Array, data:Uint8Array}}
 */
export function encryptCcmpPayload(options = {}) {
  const key = fixed(options.key, CCMP_KEY_SIZE, 'CCMP key');
  const pn = packetNumber(options.pn == null ? 0 : options.pn);
  const header = encodeCcmpHeader({ pn, keyId: options.keyId });
  const nonce = buildCcmpNonce({
    address: options.addr2,
    pn,
    priority: options.priority,
  });
  const aad = buildCcmpAad(options);
  const { ciphertext, mic } = ccmEncrypt(key, nonce, aad, options.payload, CCMP_MIC_SIZE);
  return { header, ciphertext, mic, data: concatBytes(header, ciphertext, mic) };
}

/**
 * Verify and decrypt a CCMP-protected frame body.
 * @param {object} options
 * @returns {{header:object, plaintext:Uint8Array}}
 */
export function decryptCcmpPayload(options = {}) {
  const key = fixed(options.key, CCMP_KEY_SIZE, 'CCMP key');
  const data = toBytes(options.data);
  if (data.length < CCMP_HEADER_SIZE + CCMP_MIC_SIZE) {
    throw new RangeError('ccmp: protected payload is too short');
  }
  const header = decodeCcmpHeader(data);
  const ciphertext = data.subarray(CCMP_HEADER_SIZE, data.length - CCMP_MIC_SIZE);
  const mic = data.subarray(data.length - CCMP_MIC_SIZE);
  const nonce = buildCcmpNonce({
    address: options.addr2,
    pn: header.pn,
    priority: options.priority,
  });
  const aad = buildCcmpAad(options);
  const plaintext = ccmDecrypt(key, nonce, aad, ciphertext, mic, CCMP_MIC_SIZE);
  return { header, plaintext };
}

/**
 * Protect a frame body with GCMP-128.
 * @param {object} options
 * @returns {{header:Uint8Array, ciphertext:Uint8Array, mic:Uint8Array, data:Uint8Array}}
 */
export function encryptGcmpPayload(options = {}) {
  const key = fixed(options.key, 16, 'GCMP key');
  const pn = packetNumber(options.pn == null ? 0 : options.pn);
  const header = encodeCcmpHeader({ pn, keyId: options.keyId });
  const nonce = buildGcmpNonce({ address: options.addr2, pn });
  const aad = buildCcmpAad(options);
  const { ciphertext, tag } = aesGcmEncrypt(key, nonce, options.payload, aad);
  return { header, ciphertext, mic: tag, data: concatBytes(header, ciphertext, tag) };
}

/**
 * Verify and decrypt a GCMP-protected frame body.
 * @param {object} options
 * @returns {{header:object, plaintext:Uint8Array}}
 */
export function decryptGcmpPayload(options = {}) {
  const key = fixed(options.key, 16, 'GCMP key');
  const data = toBytes(options.data);
  if (data.length < CCMP_HEADER_SIZE + GCMP_MIC_SIZE) {
    throw new RangeError('ccmp: protected GCMP payload is too short');
  }
  const header = decodeCcmpHeader(data);
  const ciphertext = data.subarray(CCMP_HEADER_SIZE, data.length - GCMP_MIC_SIZE);
  const mic = data.subarray(data.length - GCMP_MIC_SIZE);
  const nonce = buildGcmpNonce({ address: options.addr2, pn: header.pn });
  const aad = buildCcmpAad(options);
  return { header, plaintext: aesGcmDecrypt(key, nonce, ciphertext, mic, aad) };
}

