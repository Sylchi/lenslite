/**
 * Voice codecs, RTP clock rates and DTMF frequencies.
 *
 * In software, "voice frequencies" means sampling and framing, not RF: an
 * 8 kHz narrowband codec, a 16 kHz wideband codec, a 48 kHz RTP clock, or the
 * two tones that make a DTMF digit. This module owns those constants and the
 * static RTP payload-type mapping.
 */

import { RadioFormatError } from '../errors.js';

/** The classic narrowband telephone passband, in Hz. */
export const VOICE_BAND = Object.freeze({ low: 300, high: 3400 });

/** AMR-NB mode bit rates in kbit/s (3GPP TS 26.071). */
export const AMR_NB_MODES = Object.freeze([4.75, 5.15, 5.9, 6.7, 7.4, 7.95, 10.2, 12.2]);
/** AMR-WB mode bit rates in kbit/s (3GPP TS 26.171). */
export const AMR_WB_MODES = Object.freeze([6.6, 8.85, 12.65, 14.25, 15.85, 18.25, 19.85, 23.05, 23.85]);

/**
 * Codec descriptions. `sampleRates` is the set of supported audio sampling
 * rates; `clockRate` is the RTP timestamp clock, which can differ (G.722 is
 * sampled at 16 kHz but timestamps at 8 kHz).
 */
export const VOICE_CODECS = Object.freeze([
  Object.freeze({
    id: 'pcmu',
    name: 'G.711 µ-law',
    sampleRates: Object.freeze([8000]),
    clockRate: 8000,
    bitRate: 64000,
    frameMs: 20,
    samplesPerFrame: 160,
    rtpPayloadType: 0,
    description: 'Narrowband companded PCM used by the PSTN',
  }),
  Object.freeze({
    id: 'pcma',
    name: 'G.711 A-law',
    sampleRates: Object.freeze([8000]),
    clockRate: 8000,
    bitRate: 64000,
    frameMs: 20,
    samplesPerFrame: 160,
    rtpPayloadType: 8,
    description: 'Narrowband companded PCM, common outside North America',
  }),
  Object.freeze({
    id: 'g722',
    name: 'G.722',
    sampleRates: Object.freeze([16000]),
    clockRate: 8000,
    bitRate: 64000,
    frameMs: 20,
    samplesPerFrame: 320,
    rtpPayloadType: 9,
    description: 'Wideband ADPCM; RTP timestamps advance at 8 kHz',
  }),
  Object.freeze({
    id: 'gsm-fr',
    name: 'GSM-FR',
    sampleRates: Object.freeze([8000]),
    clockRate: 8000,
    bitRate: 13200,
    frameMs: 20,
    samplesPerFrame: 160,
    rtpPayloadType: 3,
    description: 'Full-rate GSM speech codec',
  }),
  Object.freeze({
    id: 'amr-nb',
    name: 'AMR-NB',
    sampleRates: Object.freeze([8000]),
    clockRate: 8000,
    bitRate: 12200,
    bitRates: AMR_NB_MODES,
    frameMs: 20,
    samplesPerFrame: 160,
    rtpPayloadType: null,
    description: 'Adaptive multi-rate narrowband; dynamic payload type',
  }),
  Object.freeze({
    id: 'amr-wb',
    name: 'AMR-WB',
    sampleRates: Object.freeze([16000]),
    clockRate: 16000,
    bitRate: 23850,
    bitRates: AMR_WB_MODES,
    frameMs: 20,
    samplesPerFrame: 320,
    rtpPayloadType: null,
    description: 'Adaptive multi-rate wideband; dynamic payload type',
  }),
  Object.freeze({
    id: 'evs',
    name: 'EVS',
    sampleRates: Object.freeze([8000, 16000, 32000, 48000]),
    clockRate: 16000,
    bitRate: 128000,
    bitRates: Object.freeze([5.9, 7.2, 8.0, 9.6, 13.2, 16.4, 24.4, 32.0, 48.0, 64.0, 96.0, 128.0]),
    frameMs: 20,
    samplesPerFrame: 320,
    rtpPayloadType: null,
    description: 'Enhanced Voice Services; RTP timestamps use a 16 kHz clock',
  }),
  Object.freeze({
    id: 'opus',
    name: 'Opus',
    sampleRates: Object.freeze([8000, 12000, 16000, 24000, 48000]),
    clockRate: 48000,
    bitRate: 510000,
    bitRates: Object.freeze([6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 256, 510]),
    frameMs: 20,
    samplesPerFrame: 960,
    rtpPayloadType: null,
    description: 'Interactive audio; always timestamps at 48 kHz',
  }),
]);

const CODEC_BY_ID = new Map(VOICE_CODECS.map((codec) => [codec.id, codec]));
const CODEC_BY_PAYLOAD_TYPE = new Map(
  VOICE_CODECS.filter((codec) => codec.rtpPayloadType !== null).map((codec) => [codec.rtpPayloadType, codec]),
);

/**
 * Look up a codec by id (`pcmu`, `amr-wb`, `opus`, ...).
 * @param {string} id
 * @returns {any}
 */
export function voiceCodec(id) {
  const codec = CODEC_BY_ID.get(String(id).toLowerCase());
  if (!codec) throw new RadioFormatError('unknown voice codec', { field: 'codec', value: id });
  return codec;
}

/**
 * Look up a static RTP payload type. Dynamic types return null.
 * @param {number} payloadType
 * @returns {any}
 */
export function codecForRtpPayloadType(payloadType) {
  return CODEC_BY_PAYLOAD_TYPE.get(payloadType) || null;
}

/**
 * RTP timestamp clock rate for a codec.
 * @param {string} id
 * @returns {number}
 */
export function rtpClockRate(id) {
  return voiceCodec(id).clockRate;
}

/**
 * Number of RTP timestamp units in one frame.
 * @param {string} id
 * @param {number} [frameMs]
 * @returns {number}
 */
export function rtpTimestampIncrement(id, frameMs) {
  const codec = voiceCodec(id);
  const ms = frameMs === undefined ? codec.frameMs : frameMs;
  if (typeof ms !== 'number' || ms <= 0) {
    throw new RadioFormatError('frame length must be a positive number of milliseconds', {
      field: 'frameMs',
      value: frameMs,
    });
  }
  return Math.round((codec.clockRate * ms) / 1000);
}

/** DTMF row frequencies in Hz (ITU-T Q.23). */
export const DTMF_ROWS = Object.freeze([697, 770, 852, 941]);
/** DTMF column frequencies in Hz. */
export const DTMF_COLUMNS = Object.freeze([1209, 1336, 1477, 1633]);

const DTMF_LAYOUT = Object.freeze([
  Object.freeze(['1', '2', '3', 'A']),
  Object.freeze(['4', '5', '6', 'B']),
  Object.freeze(['7', '8', '9', 'C']),
  Object.freeze(['*', '0', '#', 'D']),
]);

/** Every DTMF symbol with its low and high tone. */
export const DTMF_TONES = Object.freeze(
  DTMF_LAYOUT.flatMap((row, rowIndex) =>
    row.map((symbol, columnIndex) =>
      Object.freeze({
        symbol,
        low: DTMF_ROWS[rowIndex],
        high: DTMF_COLUMNS[columnIndex],
      }),
    ),
  ),
);

const DTMF_BY_SYMBOL = new Map(DTMF_TONES.map((tone) => [tone.symbol, tone]));

/**
 * DTMF low/high tone pair for a symbol.
 * @param {string} symbol one of 0-9, *, #, A-D
 * @returns {{symbol: string, low: number, high: number}}
 */
export function dtmfFrequency(symbol) {
  const tone = DTMF_BY_SYMBOL.get(String(symbol).toUpperCase());
  if (!tone) throw new RadioFormatError('unknown DTMF symbol', { field: 'symbol', value: symbol });
  return tone;
}

/**
 * Find the DTMF symbol for a tone pair, or null. Frequencies must be within
 * `tolerance` Hz (1.5% by default, the usual DTMF acceptance window).
 * @param {number} low
 * @param {number} high
 * @param {number} [tolerance]
 * @returns {string|null}
 */
export function dtmfSymbolForTones(low, high, tolerance = 0.015) {
  for (const tone of DTMF_TONES) {
    if (Math.abs(tone.low - low) <= tone.low * tolerance && Math.abs(tone.high - high) <= tone.high * tolerance) {
      return tone.symbol;
    }
  }
  return null;
}
