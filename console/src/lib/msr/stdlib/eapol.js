/**
 * Pure-JS EAPOL / EAP and EAPOL-Key codecs for RSNA (WPA2/WPA3).
 *
 * The EAPOL-Key descriptor layout follows IEEE 802.11-2016 clause 12.7 and the
 * IEEE 802.1X EAPOL frame format. MIC calculation supports the two algorithms
 * used by RSN: HMAC-SHA1-128 for key descriptor versions 1 and 2, and
 * AES-128-CMAC for version 3. The legacy version-0 HMAC-MD5 mode is rejected
 * explicitly rather than being silently mis-computed.
 */

import { aesCmac, aesKeyUnwrap, aesKeyWrap } from './aes.js';
import { toBytes, hexToBytes } from './bytes.js';
import { timingSafeEqual } from './crypto.js';
import { encodeElement, parseElements, ELEMENT_ID } from './ieee80211.js';
import { hmac } from './hmac.js';

export const EAPOL_TYPE = Object.freeze({
  EAP_PACKET: 0,
  START: 1,
  LOGOFF: 2,
  KEY: 3,
  ASF_ALERT: 4,
  ENCAPSULATED_ASF_ALERT: 5,
});

export const EAP_CODE = Object.freeze({
  REQUEST: 1,
  RESPONSE: 2,
  SUCCESS: 3,
  FAILURE: 4,
});

export const EAP_TYPE = Object.freeze({
  IDENTITY: 1,
  NOTIFICATION: 2,
  NAK: 3,
  MD5_CHALLENGE: 4,
  ONE_TIME_PASSWORD: 5,
  GENERIC_TOKEN_CARD: 6,
  EXPANDED_TYPES: 254,
  EXPERIMENTAL: 255,
});

export const KEY_DESCRIPTOR_TYPE = Object.freeze({
  RSN: 2,
  WPA: 254,
});

export const KEY_INFO = Object.freeze({
  VERSION_MASK: 0x0007,
  VERSION_SHIFT: 0,
  PAIRWISE: 0x0008,
  INSTALL: 0x0010,
  ACK: 0x0020,
  MIC: 0x0040,
  SECURE: 0x0080,
  ERROR: 0x0100,
  REQUEST: 0x0200,
  ENCRYPTED_KEY_DATA: 0x0400,
  SMK_MESSAGE: 0x0800,
});

export const KEY_DATA_TYPE = Object.freeze({
  GTK: 1,
  MAC_ADDRESS: 3,
  PMKID: 4,
  SMK: 5,
  IGTK: 9,
  BIGTK: 10,
});

const EAPOL_HEADER_SIZE = 4;
const KEY_BODY_SIZE = 95;
const KEY_BODY_MIC_OFFSET = 77;
const EAPOL_KEY_MIC_OFFSET = EAPOL_HEADER_SIZE + KEY_BODY_MIC_OFFSET;
const RSN_OUI = Uint8Array.of(0x00, 0x0f, 0xac);
const EMPTY = new Uint8Array(0);

/** @param {number} value @param {number} max @param {string} what @returns {number} */
function uint(value, max, what) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > max) {
    throw new RangeError(`eapol: ${what} out of range: ${value}`);
  }
  return number;
}

/** @param {any} value @param {number} length @param {string} what @returns {Uint8Array} */
function fixed(value, length, what) {
  const data = toBytes(value);
  if (data.length !== length) throw new RangeError(`eapol: ${what} must be ${length} bytes`);
  return data;
}

/** @param {Uint8Array} data @param {number} offset @param {number} length */
function checkRange(data, offset, length) {
  if (!Number.isInteger(offset) || offset < 0 || offset + length > data.length) {
    throw new RangeError(`eapol: structure access out of range: ${offset}+${length}`);
  }
}

/** @param {Uint8Array} out @param {number} offset @param {number} value */
function writeU16BE(out, offset, value) {
  out[offset] = (value >>> 8) & 0xff;
  out[offset + 1] = value & 0xff;
}

/** @param {Uint8Array} data @param {number} offset @returns {number} */
function readU16BE(data, offset) {
  checkRange(data, offset, 2);
  return (data[offset] << 8) | data[offset + 1];
}

/** @param {Uint8Array} out @param {number} offset @param {number|bigint} value */
function writeU64BE(out, offset, value) {
  let current = BigInt(value);
  for (let i = 7; i >= 0; i--) {
    out[offset + i] = Number(current & 0xffn);
    current >>= 8n;
  }
}

/** @param {Uint8Array} data @param {number} offset @returns {bigint} */
function readU64BE(data, offset) {
  let value = 0n;
  for (let i = 0; i < 8; i++) value = (value << 8n) | BigInt(data[offset + i]);
  return value;
}

/**
 * Encode an EAPOL frame.
 * @param {object} frame
 * @returns {Uint8Array}
 */
export function encodeEapol(frame = {}) {
  const version = uint(frame.version == null ? 2 : frame.version, 0xff, 'EAPOL version');
  const type = uint(frame.type, 0xff, 'EAPOL type');
  const payload = toBytes(frame.payload);
  if (payload.length > 0xffff) throw new RangeError('eapol: payload exceeds 65535 bytes');
  const out = new Uint8Array(EAPOL_HEADER_SIZE + payload.length);
  out[0] = version;
  out[1] = type;
  writeU16BE(out, 2, payload.length);
  out.set(payload, EAPOL_HEADER_SIZE);
  return out;
}

/**
 * Parse an EAPOL frame.
 * @param {any} input
 * @returns {{version:number, type:number, length:number, payload:Uint8Array}}
 */
export function parseEapol(input) {
  const data = toBytes(input);
  checkRange(data, 0, EAPOL_HEADER_SIZE);
  const length = readU16BE(data, 2);
  if (EAPOL_HEADER_SIZE + length > data.length) {
    throw new Error('eapol: frame length exceeds buffer');
  }
  const payload = data.subarray(EAPOL_HEADER_SIZE, EAPOL_HEADER_SIZE + length);
  const packet = {
    version: data[0], type: data[1], length, payload,
    trailing: data.subarray(EAPOL_HEADER_SIZE + length),
  };
  if (packet.type === EAPOL_TYPE.KEY) packet.key = parseKeyBody(payload);
  if (packet.type === EAPOL_TYPE.EAP_PACKET) packet.eap = parseEap(payload);
  return packet;
}

/**
 * Encode an EAP packet.
 * @param {object} packet
 * @returns {Uint8Array}
 */
export function encodeEap(packet = {}) {
  const code = uint(packet.code, 0xff, 'EAP code');
  const id = uint(packet.id == null ? 1 : packet.id, 0xff, 'EAP identifier');
  const type = packet.type == null ? null : uint(packet.type, 0xff, 'EAP type');
  const data = toBytes(packet.data);
  const length = 4 + (type == null ? 0 : 1) + data.length;
  if (length > 0xffff) throw new RangeError('eapol: EAP packet exceeds 65535 bytes');
  const out = new Uint8Array(length);
  out[0] = code;
  out[1] = id;
  writeU16BE(out, 2, length);
  let offset = 4;
  if (type != null) out[offset++] = type;
  out.set(data, offset);
  return out;
}

/**
 * @param {any} input
 * @returns {{code:number, id:number, length:number, type:number|null, data:Uint8Array}}
 */
export function parseEap(input) {
  const data = toBytes(input);
  checkRange(data, 0, 4);
  const length = readU16BE(data, 2);
  if (length < 4 || length > data.length) throw new Error('eapol: invalid EAP length');
  const code = data[0];
  const hasType = code === EAP_CODE.REQUEST || code === EAP_CODE.RESPONSE;
  if (hasType && length < 5) throw new Error('eapol: request/response without EAP type');
  return {
    code,
    id: data[1],
    length,
    type: hasType ? data[4] : null,
    data: data.subarray(hasType ? 5 : 4, length),
  };
}

/**
 * Encode the 16-bit EAPOL-Key information field.
 * @param {object} fields
 * @returns {number}
 */
export function encodeKeyInfo(fields = {}) {
  const version = uint(fields.descriptorVersion == null ? 2 : fields.descriptorVersion, 0x7, 'key descriptor version');
  const pairwise = fields.pairwise == null
    ? (fields.keyType == null ? true : fields.keyType === 'pairwise')
    : Boolean(fields.pairwise);
  return (version |
    (pairwise ? KEY_INFO.PAIRWISE : 0) |
    (fields.install ? KEY_INFO.INSTALL : 0) |
    (fields.ack ? KEY_INFO.ACK : 0) |
    (fields.mic ? KEY_INFO.MIC : 0) |
    (fields.secure ? KEY_INFO.SECURE : 0) |
    (fields.error ? KEY_INFO.ERROR : 0) |
    (fields.request ? KEY_INFO.REQUEST : 0) |
    (fields.encryptedKeyData ? KEY_INFO.ENCRYPTED_KEY_DATA : 0) |
    (fields.smkMessage ? KEY_INFO.SMK_MESSAGE : 0)) & 0xffff;
}

/** @param {number} value @returns {object} */
export function parseKeyInfo(value) {
  const v = Number(value) & 0xffff;
  return {
    descriptorVersion: v & KEY_INFO.VERSION_MASK,
    pairwise: (v & KEY_INFO.PAIRWISE) !== 0,
    install: (v & KEY_INFO.INSTALL) !== 0,
    ack: (v & KEY_INFO.ACK) !== 0,
    mic: (v & KEY_INFO.MIC) !== 0,
    secure: (v & KEY_INFO.SECURE) !== 0,
    error: (v & KEY_INFO.ERROR) !== 0,
    request: (v & KEY_INFO.REQUEST) !== 0,
    encryptedKeyData: (v & KEY_INFO.ENCRYPTED_KEY_DATA) !== 0,
    smkMessage: (v & KEY_INFO.SMK_MESSAGE) !== 0,
  };
}

/**
 * Encode a complete EAPOL-Key frame, including the four-byte EAPOL header.
 * @param {object} key
 * @returns {Uint8Array}
 */
export function encodeEapolKey(key = {}) {
  const descriptorType = uint(key.descriptorType == null ? KEY_DESCRIPTOR_TYPE.RSN : key.descriptorType, 0xff, 'descriptor type');
  const keyInfo = key.keyInfo == null ? encodeKeyInfo(key) : uint(key.keyInfo, 0xffff, 'key info');
  const keyLength = uint(key.keyLength == null ? 0 : key.keyLength, 0xffff, 'key length');
  const body = new Uint8Array(KEY_BODY_SIZE + toBytes(key.keyData).length);
  const keyData = toBytes(key.keyData);
  if (keyData.length > 0xffff) throw new RangeError('eapol: key data exceeds 65535 bytes');
  body[0] = descriptorType;
  writeU16BE(body, 1, keyInfo);
  writeU16BE(body, 3, keyLength);
  writeU64BE(body, 5, key.replayCounter == null ? 0n : key.replayCounter);
  body.set(fixed(key.nonce == null ? new Uint8Array(32) : key.nonce, 32, 'key nonce'), 13);
  body.set(fixed(key.iv == null ? new Uint8Array(16) : key.iv, 16, 'key IV'), 45);
  body.set(fixed(key.rsc == null ? new Uint8Array(8) : key.rsc, 8, 'key RSC'), 61);
  body.set(fixed(key.keyId == null ? new Uint8Array(8) : key.keyId, 8, 'key ID'), 69);
  const micValue = key.keyMic != null
    ? key.keyMic
    : (key.mic != null && typeof key.mic === 'object' ? key.mic : new Uint8Array(16));
  body.set(fixed(micValue, 16, 'key MIC'), KEY_BODY_MIC_OFFSET);
  writeU16BE(body, 93, keyData.length);
  body.set(keyData, 95);
  return encodeEapol({
    version: key.version == null ? 2 : key.version,
    type: EAPOL_TYPE.KEY,
    payload: body,
  });
}

/**
 * Parse an EAPOL-Key body (the bytes after the four-byte EAPOL header).
 * @param {any} input
 * @returns {object}
 */
function parseKeyBody(input) {
  const data = toBytes(input);
  if (data.length < KEY_BODY_SIZE) throw new Error('eapol: EAPOL-Key body is truncated');
  const keyInfo = readU16BE(data, 1);
  const keyDataLength = readU16BE(data, 93);
  if (95 + keyDataLength > data.length) throw new Error('eapol: key data length exceeds body');
  return {
    descriptorType: data[0],
    keyInfo,
    ...parseKeyInfo(keyInfo),
    keyLength: readU16BE(data, 3),
    replayCounter: readU64BE(data, 5),
    nonce: data.subarray(13, 45),
    iv: data.subarray(45, 61),
    rsc: data.subarray(61, 69),
    keyId: data.subarray(69, 77),
    keyMic: data.subarray(KEY_BODY_MIC_OFFSET, KEY_BODY_MIC_OFFSET + 16),
    keyDataLength,
    keyData: data.subarray(95, 95 + keyDataLength),
    trailing: data.subarray(95 + keyDataLength),
  };
}

/**
 * Parse a complete EAPOL-Key packet.
 * @param {any} input
 * @returns {object}
 */
export function parseEapolKey(input) {
  const packet = parseEapol(input);
  if (packet.type !== EAPOL_TYPE.KEY) throw new Error('eapol: frame is not an EAPOL-Key');
  return { version: packet.version, type: packet.type, ...packet.key };
}

/**
 * MIC algorithm for a key descriptor version.
 * @param {number} version
 * @returns {'hmac-sha1'|'aes-cmac'}
 */
export function micAlgorithm(version) {
  const v = uint(version, 0x7, 'key descriptor version');
  if (v === 1 || v === 2) return 'hmac-sha1';
  if (v === 3) return 'aes-cmac';
  if (v === 0) throw new Error('eapol: HMAC-MD5 key descriptor version is not supported');
  throw new Error(`eapol: unsupported key descriptor version ${v}`);
}

/**
 * Compute the 16-byte EAPOL-Key MIC over a packet with the MIC field zeroed.
 * @param {any} packet full EAPOL-Key frame
 * @param {any} kck
 * @param {{algorithm?:string}} [options]
 * @returns {Uint8Array}
 */
export function computeKeyMic(packet, kck, options = {}) {
  const data = toBytes(packet);
  const parsed = parseEapolKey(data);
  const algorithm = options.algorithm || micAlgorithm(parsed.descriptorVersion);
  const clear = new Uint8Array(data);
  clear.fill(0, EAPOL_KEY_MIC_OFFSET, EAPOL_KEY_MIC_OFFSET + 16);
  const key = toBytes(kck);
  if (algorithm === 'aes-cmac') return aesCmac(key, clear);
  if (algorithm === 'hmac-sha1') return hmac('sha1', key, clear).subarray(0, 16);
  throw new Error(`eapol: unsupported MIC algorithm ${algorithm}`);
}

/**
 * Verify an EAPOL-Key MIC in constant time.
 * @param {any} packet
 * @param {any} kck
 * @param {any} [mic] defaults to the MIC inside `packet`
 * @param {{algorithm?:string}} [options]
 * @returns {boolean}
 */
export function verifyKeyMic(packet, kck, mic, options = {}) {
  const parsed = parseEapolKey(packet);
  const expected = computeKeyMic(packet, kck, options);
  return timingSafeEqual(expected, mic == null ? parsed.keyMic : toBytes(mic));
}

/**
 * Return a copy of an EAPOL-Key packet with the MIC field replaced.
 * @param {any} packet
 * @param {any} mic
 * @returns {Uint8Array}
 */
export function setKeyMic(packet, mic) {
  const data = new Uint8Array(toBytes(packet));
  if (data.length < EAPOL_KEY_MIC_OFFSET + 16) throw new RangeError('eapol: packet is too short');
  data.set(fixed(mic, 16, 'MIC'), EAPOL_KEY_MIC_OFFSET);
  return data;
}

/**
 * Encode a GTK key data element (KDE) for the EAPOL-Key key-data field.
 * @param {object} options
 * @returns {Uint8Array}
 */
export function encodeGtkKde(options = {}) {
  const keyId = uint(options.keyId == null ? 1 : options.keyId, 0x3, 'GTK key id');
  const gtk = toBytes(options.gtk);
  if (gtk.length === 0) throw new Error('eapol: GTK must not be empty');
  const body = new Uint8Array(6 + gtk.length);
  body.set(RSN_OUI, 0);
  body[3] = KEY_DATA_TYPE.GTK;
  body[4] = keyId | (options.tx ? 0x04 : 0);
  body[5] = 0;
  body.set(gtk, 6);
  return encodeElement(ELEMENT_ID.VENDOR_SPECIFIC, body);
}

/**
 * Decode the EAPOL-Key key-data field into elements and RSN KDEs.
 * @param {any} input
 * @returns {Array<object>}
 */
export function parseKeyData(input) {
  const elements = parseElements(input);
  return elements.map((element) => {
    if (element.id !== ELEMENT_ID.VENDOR_SPECIFIC || element.body.length < 4) {
      return { id: element.id, body: element.body };
    }
    const oui = (element.body[0] << 16) | (element.body[1] << 8) | element.body[2];
    const dataType = element.body[3];
    return {
      id: element.id,
      oui,
      dataType,
      data: element.body.subarray(4),
      body: element.body,
    };
  });
}

/**
 * Wrap unencrypted EAPOL-Key key data with the KEK (RFC 3394).
 * @param {any} kek
 * @param {any} keyData
 * @returns {Uint8Array}
 */
export function wrapKeyData(kek, keyData) {
  const data = toBytes(keyData);
  if (data.length === 0) return EMPTY;
  return aesKeyWrap(kek, data);
}

/**
 * Unwrap the encrypted key-data field of an EAPOL-Key frame.
 * @param {any} kek
 * @param {any} keyData
 * @returns {Uint8Array}
 */
export function unwrapKeyData(kek, keyData) {
  const data = toBytes(keyData);
  if (data.length === 0) return EMPTY;
  return aesKeyUnwrap(kek, data);
}

/**
 * Parse a 64-hex-character pre-shared key into its 32-byte PMK form.
 * @param {string} value
 * @returns {Uint8Array}
 */
export function parsePsk64(value) {
  const text = String(value);
  if (!/^[0-9a-fA-F]{64}$/.test(text)) {
    throw new Error('eapol: PSK must be 64 hexadecimal characters');
  }
  return hexToBytes(text);
}

export { EMPTY };
