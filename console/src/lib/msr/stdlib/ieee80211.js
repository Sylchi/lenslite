/**
 * Pure-JS IEEE 802.11 MAC frame and information-element codecs.
 *
 * Frames are built without the physical-layer preamble and, by default,
 * without the 32-bit FCS. `appendFcs` adds the on-air checksum when a caller
 * needs a complete MPDU. Management, control, data and QoS-data headers are
 * covered, together with the information elements used by a station during
 * scan, authentication and association (SSID, rates, DS, RSN/WPA, HT, VHT and
 * HE containers).
 *
 * The module is a codec only: it does not schedule frames or manage a BSS.
 */

import { concatBytes, toBytes, utf8Encode } from './bytes.js';
import { parseMac } from './ethernet.js';
import { crc32 } from './zlib.js';

export const FRAME_TYPE = Object.freeze({
  MANAGEMENT: 0,
  CONTROL: 1,
  DATA: 2,
  EXTENSION: 3,
});

export const MGMT_SUBTYPE = Object.freeze({
  ASSOCIATION_REQUEST: 0,
  ASSOCIATION_RESPONSE: 1,
  REASSOCIATION_REQUEST: 2,
  REASSOCIATION_RESPONSE: 3,
  PROBE_REQUEST: 4,
  PROBE_RESPONSE: 5,
  TIMING_ADVERTISEMENT: 6,
  BEACON: 8,
  ATIM: 9,
  DISASSOCIATION: 10,
  AUTHENTICATION: 11,
  DEAUTHENTICATION: 12,
  ACTION: 13,
  ACTION_NO_ACK: 14,
});

export const CONTROL_SUBTYPE = Object.freeze({
  TRIGGER: 2,
  BEAMFORMING_REPORT_POLL: 4,
  NDP_ANNOUNCEMENT: 5,
  CONTROL_FRAME_EXTENSION: 7,
  CONTROL_WRAPPER: 8,
  BLOCK_ACK_REQUEST: 8,
  BLOCK_ACK: 9,
  PS_POLL: 10,
  RTS: 11,
  CTS: 12,
  ACK: 13,
  CF_END: 14,
  CF_END_CF_ACK: 15,
});

export const DATA_SUBTYPE = Object.freeze({
  DATA: 0,
  DATA_CF_ACK: 1,
  DATA_CF_POLL: 2,
  DATA_CF_ACK_CF_POLL: 3,
  NULL: 4,
  CF_ACK: 5,
  CF_POLL: 6,
  CF_ACK_CF_POLL: 7,
  QOS_DATA: 8,
  QOS_DATA_CF_ACK: 9,
  QOS_DATA_CF_POLL: 10,
  QOS_DATA_CF_ACK_CF_POLL: 11,
  QOS_NULL: 12,
  QOS_CF_POLL: 14,
  QOS_CF_ACK_CF_POLL: 15,
});

export const ELEMENT_ID = Object.freeze({
  SSID: 0,
  SUPPORTED_RATES: 1,
  FH_PARAMETER_SET: 2,
  DS_PARAMETER_SET: 3,
  CF_PARAMETER_SET: 4,
  TIM: 5,
  IBSS_PARAMETER_SET: 6,
  COUNTRY: 7,
  HOPPING_PATTERN_PARAMETERS: 8,
  HOPPING_PATTERN_TABLE: 9,
  REQUEST: 10,
  BSS_LOAD: 11,
  EDCA_PARAMETER_SET: 12,
  TSPEC: 13,
  TCLAS: 14,
  SCHEDULE: 15,
  CHALLENGE_TEXT: 16,
  POWER_CONSTRAINT: 32,
  POWER_CAPABILITY: 33,
  TPC_REQUEST: 34,
  TPC_REPORT: 35,
  SUPPORTED_CHANNELS: 36,
  CHANNEL_SWITCH_ANNOUNCEMENT: 37,
  MEASUREMENT_REQUEST: 38,
  MEASUREMENT_REPORT: 39,
  QUIET: 40,
  IBSS_DFS: 41,
  ERP_INFORMATION: 42,
  HT_CAPABILITIES: 45,
  QOS_CAPABILITY: 46,
  RSN: 48,
  EXTENDED_SUPPORTED_RATES: 50,
  AP_CHANNEL_REPORT: 51,
  NEIGHBOR_REPORT: 52,
  RCPI: 53,
  MOBILITY_DOMAIN: 54,
  FAST_BSS_TRANSITION: 55,
  TIMEOUT_INTERVAL: 56,
  RIC_DATA: 57,
  DSE_REGISTERED_LOCATION: 58,
  SUPPORTED_OPERATING_CLASSES: 59,
  EXTENDED_CHANNEL_SWITCH_ANNOUNCEMENT: 60,
  HT_OPERATION: 61,
  SECONDARY_CHANNEL_OFFSET: 62,
  BSS_AVERAGE_ACCESS_DELAY: 63,
  ANTENNA: 64,
  RSNI: 65,
  MOBILITY_DOMAIN_ANNOUNCEMENT: 66,
  BSS_TERMINATION_DURATION: 67,
  BSS_AVAILABILITY: 68,
  OVERLAPPING_BSS_SCAN_PARAMETERS: 70,
  RIC_DESCRIPTOR: 75,
  MMIE: 76,
  NEIGHBOR_REPORT_VENDOR: 78,
  EXTENDED_CAPABILITIES: 127,
  VHT_CAPABILITIES: 191,
  VHT_OPERATION: 192,
  EXTENDED_BSS_LOAD: 193,
  WIDE_BANDWIDTH_CHANNEL_SWITCH: 194,
  CHANNEL_SWITCH_WRAPPER: 196,
  AID: 197,
  QUIET_CHANNEL: 198,
  OPERATING_MODE_NOTIFICATION: 199,
  REDUCED_NEIGHBOR_REPORT: 201,
  HE_CAPABILITIES: 255,
  HE_OPERATION: 255,
  VENDOR_SPECIFIC: 221,
});

/** HE capabilities and HE operation share element ID 255 with an extension ID. */
export const ELEMENT_EXTENSION_ID = Object.freeze({
  HE_CAPABILITIES: 35,
  HE_OPERATION: 36,
});

export const CAPABILITY = Object.freeze({
  ESS: 0x0001,
  IBSS: 0x0002,
  CF_POLLABLE: 0x0004,
  CF_POLL_REQUEST: 0x0008,
  PRIVACY: 0x0010,
  SHORT_PREAMBLE: 0x0020,
  PBCC: 0x0040,
  CHANNEL_AGILITY: 0x0080,
  SPECTRUM_MANAGEMENT: 0x0100,
  QOS: 0x0200,
  SHORT_SLOT_TIME: 0x0400,
  APSD: 0x0800,
  RADIO_MEASUREMENT: 0x1000,
  DSSS_OFDM: 0x2000,
  DELAYED_BLOCK_ACK: 0x4000,
  IMMEDIATE_BLOCK_ACK: 0x8000,
});

export const REASON = Object.freeze({
  UNSPECIFIED: 1,
  PREVIOUS_AUTH_INVALID: 2,
  DEAUTH_LEAVING: 3,
  DISASSOC_INACTIVITY: 4,
  DISASSOC_AP_BUSY: 5,
  CLASS2_FRAME_FROM_NONAUTH: 6,
  CLASS3_FRAME_FROM_NONASSOC: 7,
  DISASSOC_LEAVING: 8,
  NOT_AUTHENTICATED: 9,
  POWER_CAPABILITY_UNACCEPTABLE: 10,
  DISASSOC_POWER_CAPABILITY: 11,
  DISASSOC_BSS_TRANSITION: 12,
  INVALID_ELEMENT: 13,
  MIC_FAILURE: 14,
  FOUR_WAY_TIMEOUT: 15,
  GROUP_KEY_TIMEOUT: 16,
  ELEMENT_DIFFERENT: 17,
  MULTICAST_CIPHER_NOT_VALID: 18,
  UNICAST_CIPHER_NOT_VALID: 19,
  AKM_NOT_VALID: 20,
  UNSUPPORTED_RSN_VERSION: 21,
  INVALID_RSN_CAPABILITIES: 22,
  IEEE8021X_AUTH_FAILED: 23,
  CIPHER_SUITE_REJECTED: 24,
  TDLS_UNREACHABLE: 25,
  TDLS_TEARDOWN: 26,
  DISASSOC_MISSING_MIC: 30,
});

/** RSN cipher suite selectors (OUI 00:0f:ac followed by the suite type). */
export const CIPHER = Object.freeze({
  USE_GROUP: 0x000fac00,
  WEP40: 0x000fac01,
  TKIP: 0x000fac02,
  CCMP: 0x000fac04,
  WEP104: 0x000fac05,
  BIP_CMAC_128: 0x000fac06,
  GCMP_128: 0x000fac08,
  GCMP_256: 0x000fac09,
  CCMP_256: 0x000fac0a,
  BIP_GMAC_128: 0x000fac0b,
  BIP_GMAC_256: 0x000fac0c,
  BIP_CMAC_256: 0x000fac0d,
});

/** RSN authentication and key management suite selectors. */
export const AKM = Object.freeze({
  IEEE8021X: 0x000fac01,
  PSK: 0x000fac02,
  FT_IEEE8021X: 0x000fac03,
  FT_PSK: 0x000fac04,
  IEEE8021X_SHA256: 0x000fac05,
  PSK_SHA256: 0x000fac06,
  TDLS: 0x000fac07,
  SAE: 0x000fac08,
  FT_SAE: 0x000fac09,
  AP_PEER_KEY: 0x000fac0a,
  IEEE8021X_SUITE_B: 0x000fac0b,
  IEEE8021X_SUITE_B_192: 0x000fac0c,
  FILS_SHA256: 0x000fac0d,
  FILS_SHA384: 0x000fac0e,
  OWE: 0x000fac12,
});

export const RSN_CAPABILITY = Object.freeze({
  PRE_AUTH: 0x0001,
  NO_PAIRWISE: 0x0002,
  PTKSA_REPLAY_MASK: 0x000c,
  PTKSA_REPLAY_SHIFT: 2,
  GTKSA_REPLAY_MASK: 0x0030,
  GTKSA_REPLAY_SHIFT: 4,
  MFP_REQUIRED: 0x0040,
  MFP_CAPABLE: 0x0080,
  JOINT_MULTI_BAND: 0x0100,
  PEER_KEY_ENABLED: 0x0200,
  SPP_AMSDU_CAPABLE: 0x0400,
  SPP_AMSDU_REQUIRED: 0x0800,
  PBAC: 0x1000,
  EXTENDED_KEY_ID: 0x2000,
});

const CONTROL_HEADER_LENGTH = 10;
const MGMT_HEADER_LENGTH = 24;


/** @param {number} value @param {number} max @param {string} what @returns {number} */
function uint(value, max, what) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > max) {
    throw new RangeError(`ieee80211: ${what} out of range: ${value}`);
  }
  return number;
}

/** @param {Uint8Array} data @param {number} offset @param {number} length */
function checkRange(data, offset, length) {
  if (!Number.isInteger(offset) || offset < 0 || offset + length > data.length) {
    throw new RangeError(`ieee80211: frame access out of range: ${offset}+${length}`);
  }
}

/** @param {any} value @param {number} length @param {string} what @returns {Uint8Array} */
function fixedBytes(value, length, what) {
  const data = toBytes(value);
  if (data.length !== length) throw new RangeError(`ieee80211: ${what} must be ${length} bytes`);
  return data;
}

/** @param {Uint8Array} out @param {number} offset @param {number} value */
function writeU16(out, offset, value) {
  out[offset] = value & 0xff;
  out[offset + 1] = (value >>> 8) & 0xff;
}

/** @param {Uint8Array} data @param {number} offset @returns {number} */
function readU16(data, offset) {
  return data[offset] | (data[offset + 1] << 8);
}

/** @param {Uint8Array} data @param {number} offset @param {number} length @returns {bigint} */
function readU64(data, offset, length) {
  let value = 0n;
  for (let i = length - 1; i >= 0; i--) value = (value << 8n) | BigInt(data[offset + i]);
  return value;
}

/** @param {Uint8Array} out @param {number} offset @param {number|bigint} value @param {number} length */
function writeU64(out, offset, value, length) {
  let current = BigInt(value);
  for (let i = 0; i < length; i++) {
    out[offset + i] = Number(current & 0xffn);
    current >>= 8n;
  }
}

/**
 * Encode a frame-control field.
 * @param {object} fields
 * @returns {number}
 */
export function encodeFrameControl(fields = {}) {
  const version = uint(fields.protocolVersion == null ? 0 : fields.protocolVersion, 0x3, 'protocol version');
  const type = uint(fields.type == null ? 0 : fields.type, 0x3, 'frame type');
  const subtype = uint(fields.subtype == null ? 0 : fields.subtype, 0xf, 'frame subtype');
  return (version | (type << 2) | (subtype << 4) |
    (fields.toDS ? 0x0100 : 0) | (fields.fromDS ? 0x0200 : 0) |
    (fields.moreFragments ? 0x0400 : 0) | (fields.retry ? 0x0800 : 0) |
    (fields.powerManagement ? 0x1000 : 0) | (fields.moreData ? 0x2000 : 0) |
    (fields.protectedFrame ? 0x4000 : 0) | (fields.order ? 0x8000 : 0)) & 0xffff;
}

/** @param {number} value @returns {object} */
export function decodeFrameControl(value) {
  const v = Number(value) & 0xffff;
  return {
    protocolVersion: v & 0x3,
    type: (v >>> 2) & 0x3,
    subtype: (v >>> 4) & 0xf,
    toDS: (v & 0x0100) !== 0,
    fromDS: (v & 0x0200) !== 0,
    moreFragments: (v & 0x0400) !== 0,
    retry: (v & 0x0800) !== 0,
    powerManagement: (v & 0x1000) !== 0,
    moreData: (v & 0x2000) !== 0,
    protectedFrame: (v & 0x4000) !== 0,
    order: (v & 0x8000) !== 0,
  };
}

/** @param {object} [fields] @returns {number} */
export function encodeSequenceControl(fields = {}) {
  const sequence = uint(fields.sequence == null ? 0 : fields.sequence, 0xfff, 'sequence number');
  const fragment = uint(fields.fragment == null ? 0 : fields.fragment, 0xf, 'fragment number');
  return ((sequence << 4) | fragment) & 0xffff;
}

/** @param {number} value @returns {{sequence:number, fragment:number}} */
export function decodeSequenceControl(value) {
  const v = Number(value) & 0xffff;
  return { sequence: v >>> 4, fragment: v & 0xf };
}

/**
 * QoS control field.
 * @param {object} [fields]
 * @returns {number}
 */
export function encodeQosControl(fields = {}) {
  const tid = uint(fields.tid == null ? 0 : fields.tid, 0xf, 'TID');
  const ackPolicy = uint(fields.ackPolicy == null ? 0 : fields.ackPolicy, 0x3, 'ack policy');
  return (tid | (fields.eosp ? 0x10 : 0) | (ackPolicy << 5) |
    (fields.aMsdu ? 0x80 : 0)) & 0xffff;
}

/** @param {number} value @returns {object} */
export function decodeQosControl(value) {
  const v = Number(value) & 0xffff;
  return {
    tid: v & 0xf,
    eosp: (v & 0x10) !== 0,
    ackPolicy: (v >>> 5) & 0x3,
    aMsdu: (v & 0x80) !== 0,
    queueSize: (v >>> 8) & 0xff,
  };
}

/**
 * Build a management-frame header plus body.
 * @param {object} frame
 * @returns {Uint8Array}
 */
export function buildManagementFrame(frame = {}) {
  const subtype = uint(frame.subtype, 0xf, 'management subtype');
  const header = new Uint8Array(MGMT_HEADER_LENGTH);
  writeU16(header, 0, encodeFrameControl({
    type: FRAME_TYPE.MANAGEMENT,
    subtype,
    toDS: false,
    fromDS: false,
    moreFragments: frame.moreFragments,
    retry: frame.retry,
    powerManagement: frame.powerManagement,
    moreData: frame.moreData,
    protectedFrame: frame.protectedFrame,
    order: frame.order,
  }));
  writeU16(header, 2, uint(frame.duration == null ? 0 : frame.duration, 0xffff, 'duration'));
  header.set(parseMac(frame.addr1), 4);
  header.set(parseMac(frame.addr2), 10);
  header.set(parseMac(frame.addr3), 16);
  writeU16(header, 22, encodeSequenceControl(frame));
  return concatBytes(header, toBytes(frame.body));
}

/**
 * Build an RTS, CTS or ACK control frame.
 * @param {object} frame
 * @returns {Uint8Array}
 */
export function buildControlFrame(frame = {}) {
  const subtype = uint(frame.subtype, 0xf, 'control subtype');
  const out = new Uint8Array(CONTROL_HEADER_LENGTH);
  writeU16(out, 0, encodeFrameControl({
    type: FRAME_TYPE.CONTROL,
    subtype,
    retry: frame.retry,
    powerManagement: frame.powerManagement,
    moreData: frame.moreData,
  }));
  writeU16(out, 2, uint(frame.duration == null ? 0 : frame.duration, 0xffff, 'duration'));
  out.set(parseMac(frame.addr1), 4);
  if (subtype === CONTROL_SUBTYPE.RTS) {
    const extended = new Uint8Array(16);
    extended.set(out, 0);
    extended.set(parseMac(frame.addr2), 10);
    return extended;
  }
  return concatBytes(out, toBytes(frame.body));
}

/**
 * Build a data or QoS-data frame.
 * @param {object} frame
 * @returns {Uint8Array}
 */
export function buildDataFrame(frame = {}) {
  const explicitSubtype = frame.subtype == null ? null : uint(frame.subtype, 0xf, 'data subtype');
  const qos = explicitSubtype == null
    ? (frame.qos === false ? false : Boolean(frame.qos || frame.tid != null))
    : (explicitSubtype & 0x8) !== 0;
  const subtype = explicitSubtype == null
    ? (qos ? DATA_SUBTYPE.QOS_DATA : DATA_SUBTYPE.DATA)
    : explicitSubtype;
  const toDS = Boolean(frame.toDS);
  const fromDS = Boolean(frame.fromDS);
  const hasAddr4 = toDS && fromDS;
  const headerLength = 24 + (hasAddr4 ? 6 : 0) + (qos ? 2 : 0) + (frame.order ? 4 : 0);
  const header = new Uint8Array(headerLength);
  writeU16(header, 0, encodeFrameControl({
    type: FRAME_TYPE.DATA,
    subtype,
    toDS,
    fromDS,
    moreFragments: frame.moreFragments,
    retry: frame.retry,
    powerManagement: frame.powerManagement,
    moreData: frame.moreData,
    protectedFrame: frame.protectedFrame,
    order: frame.order,
  }));
  writeU16(header, 2, uint(frame.duration == null ? 0 : frame.duration, 0xffff, 'duration'));
  header.set(parseMac(frame.addr1), 4);
  header.set(parseMac(frame.addr2), 10);
  header.set(parseMac(frame.addr3), 16);
  writeU16(header, 22, encodeSequenceControl(frame));
  let offset = 24;
  if (hasAddr4) {
    if (frame.addr4 == null) throw new Error('ieee80211: WDS data frame needs addr4');
    header.set(parseMac(frame.addr4), offset);
    offset += 6;
  }
  if (qos) {
    writeU16(header, offset, encodeQosControl({
      tid: frame.tid,
      eosp: frame.eosp,
      ackPolicy: frame.ackPolicy,
      aMsdu: frame.aMsdu,
    }));
    offset += 2;
  }
  if (frame.order) {
    const ht = frame.htControl == null ? 0 : Number(frame.htControl) >>> 0;
    header[offset] = ht & 0xff;
    header[offset + 1] = (ht >>> 8) & 0xff;
    header[offset + 2] = (ht >>> 16) & 0xff;
    header[offset + 3] = (ht >>> 24) & 0xff;
  }
  const payload = frame.llc ? encodeLlcSnap(frame.etherType || 0, frame.payload)
    : toBytes(frame.payload);
  return concatBytes(header, payload);
}

/**
 * LLC/SNAP encapsulation used by 802.11 data frames carrying Ethernet
 * protocol payloads (RFC 1042). The OUI is zero for EtherType frames.
 * @param {number} etherType
 * @param {any} payload
 * @returns {Uint8Array}
 */
export function encodeLlcSnap(etherType, payload) {
  const type = uint(etherType, 0xffff, 'EtherType');
  const header = Uint8Array.of(0xaa, 0xaa, 0x03, 0x00, 0x00, 0x00,
    (type >>> 8) & 0xff, type & 0xff);
  return concatBytes(header, toBytes(payload));
}

/** @param {any} input @returns {{oui:number, etherType:number, payload:Uint8Array}} */
export function decodeLlcSnap(input) {
  const data = toBytes(input);
  checkRange(data, 0, 8);
  if (data[0] !== 0xaa || data[1] !== 0xaa || data[2] !== 0x03) {
    throw new Error('ieee80211: not an LLC/SNAP frame');
  }
  const oui = (data[3] << 16) | (data[4] << 8) | data[5];
  const etherType = (data[6] << 8) | data[7];
  return { oui, etherType, payload: data.subarray(8) };
}

// ---------------------------------------------------------------- elements

/**
 * Encode one information element.
 * @param {number} id
 * @param {any} body
 * @returns {Uint8Array}
 */
export function encodeElement(id, body) {
  const elementId = uint(id, 0xff, 'element id');
  const data = toBytes(body);
  if (data.length > 255) throw new RangeError('ieee80211: element body exceeds 255 bytes');
  const out = new Uint8Array(2 + data.length);
  out[0] = elementId;
  out[1] = data.length;
  out.set(data, 2);
  return out;
}

/**
 * Encode a list of elements. Entries may be already-encoded byte arrays or
 * `{id, body}` objects.
 * @param {Array<Uint8Array|{id:number, body:any}>} elements
 * @returns {Uint8Array}
 */
export function encodeElements(elements = []) {
  const parts = [];
  for (const element of elements) {
    if (element instanceof Uint8Array || ArrayBuffer.isView(element)) {
      parts.push(toBytes(element));
    } else {
      parts.push(encodeElement(element.id, element.body));
    }
  }
  return concatBytes(...parts);
}

/**
 * Parse an information-element sequence.
 * @param {any} input
 * @returns {Array<{id:number, body:Uint8Array}>}
 */
export function parseElements(input) {
  const data = toBytes(input);
  const out = [];
  let offset = 0;
  while (offset < data.length) {
    if (offset + 2 > data.length) throw new Error('ieee80211: truncated element header');
    const id = data[offset];
    const length = data[offset + 1];
    if (offset + 2 + length > data.length) {
      throw new Error(`ieee80211: element ${id} length ${length} exceeds buffer`);
    }
    out.push({ id, body: data.subarray(offset + 2, offset + 2 + length) });
    offset += 2 + length;
  }
  return out;
}

/** @param {Array<{id:number, body:Uint8Array}>} elements @param {number} id @returns {Uint8Array|undefined} */
export function findElement(elements, id) {
  for (const element of elements) if (element.id === id) return element.body;
  return undefined;
}

/** @param {Array<{id:number, body:Uint8Array}>} elements @param {number} id @returns {Uint8Array[]} */
export function findElements(elements, id) {
  return elements.filter((element) => element.id === id).map((element) => element.body);
}

/** @param {string|any} ssid @returns {Uint8Array} */
export function buildSsidElement(ssid) {
  const data = typeof ssid === 'string' ? utf8Encode(ssid) : toBytes(ssid);
  if (data.length > 32) throw new RangeError('ieee80211: SSID exceeds 32 bytes');
  return encodeElement(ELEMENT_ID.SSID, data);
}

/**
 * @param {number[]} rates rates in units of 500 kbit/s
 * @param {boolean} [extended]
 * @returns {Uint8Array}
 */
export function buildSupportedRatesElement(rates, extended = false) {
  const list = Array.from(rates || []);
  if (list.length === 0) throw new Error('ieee80211: rates element needs at least one rate');
  const limit = extended ? 255 : 8;
  if (list.length > limit) throw new RangeError(`ieee80211: too many rates: ${list.length}`);
  const body = new Uint8Array(list.length);
  for (let i = 0; i < list.length; i++) body[i] = uint(list[i], 0xff, 'rate');
  return encodeElement(extended ? ELEMENT_ID.EXTENDED_SUPPORTED_RATES : ELEMENT_ID.SUPPORTED_RATES, body);
}

/** @param {number} channel @returns {Uint8Array} */
export function buildDsParameterElement(channel) {
  return encodeElement(ELEMENT_ID.DS_PARAMETER_SET, [uint(channel, 0xff, 'channel')]);
}

/** @param {any} value @returns {Uint8Array} */
export function buildExtendedCapabilitiesElement(value) {
  const data = toBytes(value);
  if (data.length === 0 || data.length > 8) {
    throw new RangeError('ieee80211: extended capabilities are 1..8 bytes');
  }
  return encodeElement(ELEMENT_ID.EXTENDED_CAPABILITIES, data);
}

/** @param {number} value @returns {Uint8Array} */
function suiteBytes(value) {
  const suite = Number(value) >>> 0;
  return Uint8Array.of((suite >>> 24) & 0xff, (suite >>> 16) & 0xff,
    (suite >>> 8) & 0xff, suite & 0xff);
}

/** @param {Uint8Array} data @param {number} offset @returns {number} */
function readSuite(data, offset) {
  checkRange(data, offset, 4);
  return ((data[offset] << 24) | (data[offset + 1] << 16) |
    (data[offset + 2] << 8) | data[offset + 3]) >>> 0;
}

/**
 * RSN information element (802.11-2016 9.4.2.24).
 * @param {object} options
 * @returns {Uint8Array}
 */
export function buildRsnElement(options = {}) {
  const version = uint(options.version == null ? 1 : options.version, 0xffff, 'RSN version');
  const group = options.groupCipher == null ? CIPHER.CCMP : options.groupCipher;
  const pairwise = Array.from(options.pairwiseCiphers || [CIPHER.CCMP]);
  const akm = Array.from(options.akmSuites || [AKM.PSK]);
  if (pairwise.length === 0 || pairwise.length > 0xffff) {
    throw new RangeError('ieee80211: RSN needs at least one pairwise cipher');
  }
  if (akm.length === 0 || akm.length > 0xffff) {
    throw new RangeError('ieee80211: RSN needs at least one AKM suite');
  }
  const parts = [
    Uint8Array.of(version & 0xff, (version >>> 8) & 0xff),
    suiteBytes(group),
    Uint8Array.of(pairwise.length & 0xff, (pairwise.length >>> 8) & 0xff),
    ...pairwise.map(suiteBytes),
    Uint8Array.of(akm.length & 0xff, (akm.length >>> 8) & 0xff),
    ...akm.map(suiteBytes),
  ];
  if (options.capabilities != null || options.pmkids != null || options.groupManagementCipher != null) {
    const capabilities = uint(options.capabilities == null ? 0 : options.capabilities, 0xffff, 'RSN capabilities');
    parts.push(Uint8Array.of(capabilities & 0xff, (capabilities >>> 8) & 0xff));
  }
  if (options.pmkids != null) {
    const pmkids = Array.from(options.pmkids);
    if (pmkids.length > 0xffff) throw new RangeError('ieee80211: too many PMKIDs');
    parts.push(Uint8Array.of(pmkids.length & 0xff, (pmkids.length >>> 8) & 0xff));
    for (const pmkid of pmkids) parts.push(fixedBytes(pmkid, 16, 'PMKID'));
  } else if (options.groupManagementCipher != null) {
    // The management cipher is preceded by PMKID Count; keep the zero count
    // when no PMKID list was requested.
    parts.push(Uint8Array.of(0, 0));
  }
  if (options.groupManagementCipher != null) {
    parts.push(suiteBytes(options.groupManagementCipher));
  }
  return encodeElement(ELEMENT_ID.RSN, concatBytes(...parts));
}

/**
 * Parse an RSN information element body (without the element header).
 * @param {any} input
 * @returns {object}
 */
export function parseRsnElement(input) {
  const data = toBytes(input);
  let offset = 0;
  const version = readU16(data, offset);
  offset += 2;
  const groupCipher = readSuite(data, offset);
  offset += 4;
  const pairwiseCount = readU16(data, offset);
  offset += 2;
  const pairwiseCiphers = [];
  for (let i = 0; i < pairwiseCount; i++) {
    pairwiseCiphers.push(readSuite(data, offset));
    offset += 4;
  }
  const akmCount = readU16(data, offset);
  offset += 2;
  const akmSuites = [];
  for (let i = 0; i < akmCount; i++) {
    akmSuites.push(readSuite(data, offset));
    offset += 4;
  }
  let capabilities = 0;
  let pmkids = [];
  let groupManagementCipher = null;
  if (offset + 2 <= data.length) {
    capabilities = readU16(data, offset);
    offset += 2;
  }
  if (offset + 2 <= data.length) {
    const count = readU16(data, offset);
    offset += 2;
    for (let i = 0; i < count; i++) {
      checkRange(data, offset, 16);
      pmkids.push(data.subarray(offset, offset + 16));
      offset += 16;
    }
  }
  if (offset + 4 <= data.length) {
    groupManagementCipher = readSuite(data, offset);
    offset += 4;
  }
  return {
    version, groupCipher, pairwiseCiphers, akmSuites, capabilities,
    pmkids, groupManagementCipher, trailing: data.subarray(offset),
  };
}

/**
 * WPA (vendor-specific) information element, the pre-RSN form with the
 * 00:50:f2 OUI.
 * @param {object} options
 * @returns {Uint8Array}
 */
export function buildWpaElement(options = {}) {
  const version = uint(options.version == null ? 1 : options.version, 0xffff, 'WPA version');
  const group = options.groupCipher == null ? 0x0050f202 : options.groupCipher;
  const pairwise = Array.from(options.pairwiseCiphers || [0x0050f202]);
  const akm = Array.from(options.akmSuites || [0x0050f202]);
  const parts = [
    Uint8Array.of(0x00, 0x50, 0xf2, 0x01),
    Uint8Array.of(version & 0xff, (version >>> 8) & 0xff),
    suiteBytes(group),
    Uint8Array.of(pairwise.length & 0xff, (pairwise.length >>> 8) & 0xff),
    ...pairwise.map(suiteBytes),
    Uint8Array.of(akm.length & 0xff, (akm.length >>> 8) & 0xff),
    ...akm.map(suiteBytes),
  ];
  if (options.capabilities != null) {
    const capabilities = uint(options.capabilities, 0xffff, 'WPA capabilities');
    parts.push(Uint8Array.of(capabilities & 0xff, (capabilities >>> 8) & 0xff));
  }
  return encodeElement(ELEMENT_ID.VENDOR_SPECIFIC, concatBytes(...parts));
}

/**
 * HT Capabilities element (802.11n). `ampdu`, `mcsSet`, `extendedCapabilities`,
 * `beamformingCapabilities` and `asel` may be supplied as raw values where a
 * caller needs exact control.
 * @param {object} options
 * @returns {Uint8Array}
 */
export function buildHtCapabilitiesElement(options = {}) {
  const info = uint(options.info == null ? 0 : options.info, 0xffff, 'HT capabilities info');
  const ampdu = uint(options.ampduParameters == null ? 0x1b : options.ampduParameters, 0xff, 'AMPDU parameters');
  const mcs = options.mcsSet == null ? defaultHtMcsSet() : fixedBytes(options.mcsSet, 16, 'HT MCS set');
  const extended = uint(options.extendedCapabilities == null ? 0 : options.extendedCapabilities, 0xffff, 'HT extended capabilities');
  const beamforming = options.beamformingCapabilities == null
    ? new Uint8Array(4) : fixedBytes(options.beamformingCapabilities, 4, 'beamforming capabilities');
  const asel = uint(options.asel == null ? 0 : options.asel, 0xff, 'ASEL');
  const body = concatBytes(
    Uint8Array.of(info & 0xff, (info >>> 8) & 0xff),
    [ampdu], mcs,
    Uint8Array.of(extended & 0xff, (extended >>> 8) & 0xff),
    beamforming, [asel],
  );
  return encodeElement(ELEMENT_ID.HT_CAPABILITIES, body);
}

/** @returns {Uint8Array} a 16-byte MCS set supporting MCS 0..7 on one stream */
function defaultHtMcsSet() {
  const out = new Uint8Array(16);
  out[0] = 0xff;
  return out;
}

/**
 * VHT Capabilities element (802.11ac).
 * @param {object} options
 * @returns {Uint8Array}
 */
export function buildVhtCapabilitiesElement(options = {}) {
  const info = uint(options.info == null ? 0 : options.info, 0xffffffff, 'VHT capabilities info');
  const mcs = options.mcsSet == null ? defaultVhtMcsSet() : fixedBytes(options.mcsSet, 8, 'VHT MCS set');
  const body = new Uint8Array(12);
  body[0] = info & 0xff;
  body[1] = (info >>> 8) & 0xff;
  body[2] = (info >>> 16) & 0xff;
  body[3] = (info >>> 24) & 0xff;
  body.set(mcs, 4);
  return encodeElement(ELEMENT_ID.VHT_CAPABILITIES, body);
}

/** @returns {Uint8Array} RX/TX MCS maps for one spatial stream, MCS 0..8 */
function defaultVhtMcsSet() {
  return Uint8Array.of(0x02, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00);
}

/**
 * Size in octets of the variable HE PPE Thresholds field for a given header
 * octet. The header contains the NSS count (3 bits) and RU index bitmap
 * (4 bits); each set RU index contributes one 6-bit threshold pair per NSS.
 * @param {number} header
 * @returns {number}
 */
function hePpeThresholdSize(header) {
  const ru = (header >>> 3) & 0xf;
  let ruCount = 0;
  for (let bit = 0; bit < 4; bit++) if ((ru & (1 << bit)) !== 0) ruCount++;
  const nss = (header & 0x7) + 1;
  return ((ruCount * nss * 6 + 7) + 7) >> 3;
}

/**
 * HE Capabilities element (802.11ax). The MAC, PHY and MCS fields are
 * structured by the caller because their widths vary with the supported
 * channel widths; this function validates the widths and emits the extension
 * element. The optional PPE thresholds must include their header octet, and
 * the optional 6 GHz capabilities are exactly two octets.
 * @param {object} options
 * @returns {Uint8Array}
 */
export function buildHeCapabilitiesElement(options = {}) {
  const mac = fixedBytes(options.macCapabilities || new Uint8Array(6), 6, 'HE MAC capabilities');
  const phy = fixedBytes(options.phyCapabilities || new Uint8Array(11), 11, 'HE PHY capabilities');
  const mcs = toBytes(options.mcsAndNss || new Uint8Array(4));
  if (mcs.length !== 4 && mcs.length !== 8 && mcs.length !== 12) {
    throw new RangeError('ieee80211: HE MCS/NSS set must be 4, 8 or 12 bytes');
  }
  const parts = [
    [ELEMENT_EXTENSION_ID.HE_CAPABILITIES],
    mac, phy, mcs,
  ];
  const ppePresent = (phy[6] & 0x80) !== 0;
  if (ppePresent) {
    if (options.ppeThresholds == null) {
      throw new Error('ieee80211: PHY capabilities require HE PPE thresholds');
    }
    const ppe = toBytes(options.ppeThresholds);
    if (ppe.length === 0) throw new RangeError('ieee80211: HE PPE thresholds are empty');
    const expected = hePpeThresholdSize(ppe[0]);
    if (ppe.length !== expected) {
      throw new RangeError(`ieee80211: HE PPE thresholds need ${expected} bytes`);
    }
    parts.push(ppe);
  } else if (options.ppeThresholds != null) {
    throw new Error('ieee80211: PHY capabilities do not advertise HE PPE thresholds');
  }
  if (options.he6GHzCapabilities != null) {
    parts.push(fixedBytes(options.he6GHzCapabilities, 2, 'HE 6 GHz capabilities'));
  }
  return encodeElement(ELEMENT_ID.HE_CAPABILITIES, concatBytes(...parts));
}

/**
 * HE Operation element (802.11ax).
 * @param {object} options
 * @returns {Uint8Array}
 */
export function buildHeOperationElement(options = {}) {
  const parameters = options.parameters == null ? new Uint8Array(3) : fixedBytes(options.parameters, 3, 'HE operation parameters');
  const bssColor = uint(options.bssColor == null ? 0 : options.bssColor, 0x3f, 'BSS color');
  const basicMcs = uint(options.basicHeMcsAndNss == null ? 0 : options.basicHeMcsAndNss, 0xffff, 'basic HE-MCS/NSS');
  const colorInfo = (bssColor |
    (options.partialBssColor ? 0x40 : 0) |
    (options.bssColorDisabled ? 0x80 : 0)) & 0xff;
  const parts = [
    [ELEMENT_EXTENSION_ID.HE_OPERATION],
    parameters,
    [colorInfo],
    [basicMcs & 0xff, (basicMcs >>> 8) & 0xff],
  ];
  if (options.vhtOperationInfo != null) {
    parts.push(fixedBytes(options.vhtOperationInfo, 3, 'VHT operation info'));
  }
  if (options.maxCoHostedBss != null) {
    parts.push([uint(options.maxCoHostedBss == null ? 0 : options.maxCoHostedBss, 0xff, 'max co-hosted BSS')]);
  }
  return encodeElement(ELEMENT_ID.HE_OPERATION, concatBytes(...parts));
}

// ----------------------------------------------------------------- frames

/** @param {object} options @returns {Uint8Array} */
export function buildBeacon(options = {}) {
  const body = new Uint8Array(12);
  writeU64(body, 0, options.timestamp == null ? 0n : options.timestamp, 8);
  writeU16(body, 8, uint(options.beaconInterval == null ? 100 : options.beaconInterval, 0xffff, 'beacon interval'));
  writeU16(body, 10, uint(options.capability == null ? CAPABILITY.ESS : options.capability, 0xffff, 'capability'));
  return buildManagementFrame({
    subtype: options.subtype == null ? MGMT_SUBTYPE.BEACON : uint(options.subtype, 0xf, 'management subtype'),
    addr1: options.addr1 || 'ff:ff:ff:ff:ff:ff',
    addr2: options.addr2,
    addr3: options.addr3 || options.addr2,
    duration: options.duration,
    sequence: options.sequence,
    body: concatBytes(body, encodeElements(options.elements)),
  });
}

/** @param {object} options @returns {Uint8Array} */
export function buildProbeRequest(options = {}) {
  return buildManagementFrame({
    subtype: MGMT_SUBTYPE.PROBE_REQUEST,
    addr1: options.addr1 || 'ff:ff:ff:ff:ff:ff',
    addr2: options.addr2,
    addr3: options.addr3 || 'ff:ff:ff:ff:ff:ff',
    duration: options.duration,
    sequence: options.sequence,
    body: encodeElements(options.elements),
  });
}

/** @param {object} options @returns {Uint8Array} */
export function buildProbeResponse(options = {}) {
  return buildBeacon({ ...options, subtype: MGMT_SUBTYPE.PROBE_RESPONSE });
}

/** @param {object} options @returns {Uint8Array} */
export function buildAuthentication(options = {}) {
  const elements = options.elements ? encodeElements(options.elements) : new Uint8Array(0);
  const body = new Uint8Array(6 + elements.length);
  writeU16(body, 0, uint(options.algorithm == null ? 0 : options.algorithm, 0xffff, 'auth algorithm'));
  writeU16(body, 2, uint(options.authSequence == null ? 1 : options.authSequence, 0xffff, 'auth sequence'));
  writeU16(body, 4, uint(options.status == null ? 0 : options.status, 0xffff, 'status'));
  body.set(elements, 6);
  return buildManagementFrame({
    subtype: MGMT_SUBTYPE.AUTHENTICATION,
    addr1: options.addr1,
    addr2: options.addr2,
    addr3: options.addr3 || options.addr1,
    duration: options.duration,
    sequence: options.sequence,
    body,
  });
}

/** @param {object} options @returns {Uint8Array} */
export function buildAssociationRequest(options = {}) {
  const capability = uint(options.capability == null ? CAPABILITY.ESS : options.capability, 0xffff, 'capability');
  const listenInterval = uint(options.listenInterval == null ? 10 : options.listenInterval, 0xffff, 'listen interval');
  const body = concatBytes(
    Uint8Array.of(capability & 0xff, (capability >>> 8) & 0xff,
      listenInterval & 0xff, (listenInterval >>> 8) & 0xff),
    encodeElements(options.elements),
  );
  return buildManagementFrame({
    subtype: MGMT_SUBTYPE.ASSOCIATION_REQUEST,
    addr1: options.addr1,
    addr2: options.addr2,
    addr3: options.addr3 || options.addr1,
    duration: options.duration,
    sequence: options.sequence,
    body,
  });
}

/** @param {object} options @returns {Uint8Array} */
export function buildReassociationRequest(options = {}) {
  const capability = uint(options.capability == null ? CAPABILITY.ESS : options.capability, 0xffff, 'capability');
  const listenInterval = uint(options.listenInterval == null ? 10 : options.listenInterval, 0xffff, 'listen interval');
  const body = concatBytes(
    Uint8Array.of(capability & 0xff, (capability >>> 8) & 0xff,
      listenInterval & 0xff, (listenInterval >>> 8) & 0xff),
    parseMac(options.currentAp),
    encodeElements(options.elements),
  );
  return buildManagementFrame({
    subtype: MGMT_SUBTYPE.REASSOCIATION_REQUEST,
    addr1: options.addr1,
    addr2: options.addr2,
    addr3: options.addr3 || options.addr1,
    duration: options.duration,
    sequence: options.sequence,
    body,
  });
}

/** @param {object} options @returns {Uint8Array} */
export function buildAssociationResponse(options = {}) {
  const capability = uint(options.capability == null ? CAPABILITY.ESS : options.capability, 0xffff, 'capability');
  const status = uint(options.status == null ? 0 : options.status, 0xffff, 'status');
  const aid = uint(options.aid == null ? 1 : options.aid, 0x7fff, 'association id');
  const body = concatBytes(
    Uint8Array.of(capability & 0xff, (capability >>> 8) & 0xff,
      status & 0xff, (status >>> 8) & 0xff,
      aid & 0xff, ((aid >>> 8) & 0x3f) | 0xc0),
    encodeElements(options.elements),
  );
  return buildManagementFrame({
    subtype: MGMT_SUBTYPE.ASSOCIATION_RESPONSE,
    addr1: options.addr1,
    addr2: options.addr2,
    addr3: options.addr3 || options.addr2,
    duration: options.duration,
    sequence: options.sequence,
    body,
  });
}

/** @param {object} options @returns {Uint8Array} */
export function buildDeauthentication(options = {}) {
  const reason = uint(options.reason == null ? REASON.UNSPECIFIED : options.reason, 0xffff, 'reason');
  return buildManagementFrame({
    subtype: MGMT_SUBTYPE.DEAUTHENTICATION,
    addr1: options.addr1,
    addr2: options.addr2,
    addr3: options.addr3 || options.addr1,
    duration: options.duration,
    sequence: options.sequence,
    body: Uint8Array.of(reason & 0xff, (reason >>> 8) & 0xff),
  });
}

/** @param {object} options @returns {Uint8Array} */
export function buildDisassociation(options = {}) {
  const reason = uint(options.reason == null ? REASON.UNSPECIFIED : options.reason, 0xffff, 'reason');
  return buildManagementFrame({
    subtype: MGMT_SUBTYPE.DISASSOCIATION,
    addr1: options.addr1,
    addr2: options.addr2,
    addr3: options.addr3 || options.addr1,
    duration: options.duration,
    sequence: options.sequence,
    body: Uint8Array.of(reason & 0xff, (reason >>> 8) & 0xff),
  });
}

/** @param {object} options @returns {Uint8Array} */
export function buildActionFrame(options = {}) {
  const body = concatBytes(
    [uint(options.category == null ? 0 : options.category, 0xff, 'action category')],
    [uint(options.action == null ? 0 : options.action, 0xff, 'action code')],
    toBytes(options.payload),
  );
  return buildManagementFrame({
    subtype: options.noAck ? MGMT_SUBTYPE.ACTION_NO_ACK : MGMT_SUBTYPE.ACTION,
    addr1: options.addr1,
    addr2: options.addr2,
    addr3: options.addr3 || options.addr1,
    duration: options.duration,
    sequence: options.sequence,
    body,
  });
}

/** @param {object} options @returns {Uint8Array} */
export function buildRts(options = {}) {
  return buildControlFrame({
    subtype: CONTROL_SUBTYPE.RTS,
    addr1: options.addr1,
    addr2: options.addr2,
    duration: options.duration,
  });
}

/** @param {object} options @returns {Uint8Array} */
export function buildCts(options = {}) {
  return buildControlFrame({
    subtype: CONTROL_SUBTYPE.CTS,
    addr1: options.addr1,
    duration: options.duration,
  });
}

/** @param {object} options @returns {Uint8Array} */
export function buildAck(options = {}) {
  return buildControlFrame({
    subtype: CONTROL_SUBTYPE.ACK,
    addr1: options.addr1,
    duration: options.duration,
  });
}

/**
 * Parse an MPDU. With `fcs: true` the trailing four bytes are validated and
 * stripped; otherwise the input is assumed to contain no FCS.
 * @param {any} input
 * @param {{fcs?:boolean, strictFcs?:boolean}} [options]
 * @returns {object}
 */
export function parseFrame(input, options = {}) {
  let data = toBytes(input);
  let fcsOk = null;
  if (options.fcs) {
    if (data.length < 4) throw new RangeError('ieee80211: frame too short for FCS');
    fcsOk = checkFcs(data);
    if (!fcsOk && options.strictFcs) throw new Error('ieee80211: FCS check failed');
    data = data.subarray(0, data.length - 4);
  }
  checkRange(data, 0, 2);
  const frameControl = readU16(data, 0);
  const control = decodeFrameControl(frameControl);
  const result = {
    frameControl,
    ...control,
    duration: data.length >= 4 ? readU16(data, 2) : 0,
    fcsOk,
  };
  if (control.type === FRAME_TYPE.MANAGEMENT) {
    checkRange(data, 0, MGMT_HEADER_LENGTH);
    parseAddresses(data, result, false);
    result.sequenceControl = readU16(data, 22);
    Object.assign(result, decodeSequenceControl(result.sequenceControl));
    result.body = data.subarray(24);
    result.payload = result.body;
    return result;
  }
  if (control.type === FRAME_TYPE.CONTROL) {
    checkRange(data, 0, CONTROL_HEADER_LENGTH);
    result.addr1 = data.subarray(4, 10);
    if (control.subtype === CONTROL_SUBTYPE.RTS) {
      checkRange(data, 0, 16);
      result.addr2 = data.subarray(10, 16);
    }
    result.body = data.subarray(control.subtype === CONTROL_SUBTYPE.RTS ? 16 : 10);
    result.payload = result.body;
    return result;
  }
  if (control.type === FRAME_TYPE.DATA) {
    const hasAddr4 = control.toDS && control.fromDS;
    const qos = (control.subtype & 0x8) !== 0;
    let offset = 24;
    parseAddresses(data, result, hasAddr4);
    if (hasAddr4) {
      checkRange(data, offset, 6);
      result.addr4 = data.subarray(offset, offset + 6);
      offset += 6;
    }
    if (qos) {
      checkRange(data, offset, 2);
      result.qosControl = readU16(data, offset);
      Object.assign(result, decodeQosControl(result.qosControl));
      offset += 2;
    }
    if (control.order) {
      checkRange(data, offset, 4);
      result.htControl = (data[offset] | (data[offset + 1] << 8) |
        (data[offset + 2] << 16) | (data[offset + 3] << 24)) >>> 0;
      offset += 4;
    }
    result.body = data.subarray(offset);
    result.payload = result.body;
    return result;
  }
  result.body = data.subarray(4);
  result.payload = result.body;
  return result;
}

/** @param {Uint8Array} data @param {object} result @param {boolean} addr4 */
function parseAddresses(data, result, addr4) {
  const length = addr4 ? 30 : MGMT_HEADER_LENGTH;
  checkRange(data, 0, length);
  result.addr1 = data.subarray(4, 10);
  result.addr2 = data.subarray(10, 16);
  result.addr3 = data.subarray(16, 22);
  result.sequenceControl = readU16(data, 22);
  Object.assign(result, decodeSequenceControl(result.sequenceControl));
}

/**
 * Compute the 802.11 FCS (CRC-32, transmitted little-endian).
 * @param {any} frame
 * @returns {number}
 */
export function fcs32(frame) {
  return crc32(toBytes(frame)) >>> 0;
}

/**
 * Append the FCS to a frame.
 * @param {any} frame
 * @returns {Uint8Array}
 */
export function appendFcs(frame) {
  const data = toBytes(frame);
  const out = new Uint8Array(data.length + 4);
  out.set(data, 0);
  const fcs = fcs32(data);
  out[data.length] = fcs & 0xff;
  out[data.length + 1] = (fcs >>> 8) & 0xff;
  out[data.length + 2] = (fcs >>> 16) & 0xff;
  out[data.length + 3] = (fcs >>> 24) & 0xff;
  return out;
}

/**
 * Check a complete on-air frame, including its FCS.
 * @param {any} frame
 * @returns {boolean}
 */
export function checkFcs(frame) {
  const data = toBytes(frame);
  if (data.length < 4) return false;
  const length = data.length;
  const expected = (data[length - 4] | (data[length - 3] << 8) |
    (data[length - 2] << 16) | (data[length - 1] << 24)) >>> 0;
  return fcs32(data.subarray(0, length - 4)) === expected;
}

/**
 * Remove the FCS from an on-air frame.
 * @param {any} frame
 * @returns {Uint8Array}
 */
export function stripFcs(frame) {
  const data = toBytes(frame);
  if (data.length < 4) throw new RangeError('ieee80211: frame too short for FCS');
  return data.subarray(0, data.length - 4);
}

/** @param {any} value @returns {string} */
export function formatAddress(value) {
  const data = parseMac(value);
  return Array.from(data, (byte) => byte.toString(16).padStart(2, '0')).join(':');
}

