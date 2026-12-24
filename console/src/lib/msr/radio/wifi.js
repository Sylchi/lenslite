/**
 * Wi-Fi channel plans.
 *
 * The 2.4 GHz, 5 GHz and 6 GHz bands use 5 MHz channel numbering with
 * different bases: `2407 + 5*ch` (channel 14 is the 2484 MHz exception),
 * `5000 + 5*ch` and `5950 + 5*ch`. 60 GHz (802.11ad/ay) uses 2160 MHz
 * channels starting at 58320 MHz.
 *
 * Wide channels are derived from the 20 MHz plan: a 40/80/160 MHz channel is
 * a contiguous group of 20 MHz channels, and its centre is the mean of the
 * group's channel numbers. This is the relationship the IEEE plans encode.
 */

import { RadioFormatError, RadioRangeError, RadioUnsupportedError } from '../errors.js';

/** 20 MHz channel numbers per band, in ascending frequency order. */
export const WIFI_20MHZ_CHANNELS = Object.freeze({
  '2.4': Object.freeze([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]),
  '5': Object.freeze([
    36, 40, 44, 48, 52, 56, 60, 64,
    100, 104, 108, 112, 116, 120, 124, 128, 132, 136, 140, 144,
    149, 153, 157, 161, 165, 169, 173, 177,
  ]),
  '6': Object.freeze(Array.from({ length: 59 }, (_, i) => 1 + 4 * i)),
  '60': Object.freeze([1, 2, 3, 4, 5, 6]),
});

const BAND_BASE = Object.freeze({ '2.4': 2407, '5': 5000, '6': 5950 });

/**
 * Normalize a band selector (`2.4ghz`, `5 GHz`, `6`, `wigig`, ...).
 * @param {string|number} band
 * @returns {'2.4'|'5'|'6'|'60'}
 */
export function normalizeWifiBand(band) {
  const key = String(band).toLowerCase().replace(/[\s_-]/g, '');
  if (key === '2.4' || key === '2.4ghz' || key === '24' || key === '24ghz') return '2.4';
  if (key === '5' || key === '5ghz') return '5';
  if (key === '6' || key === '6ghz' || key === '6e' || key === '6ghz6e') return '6';
  if (key === '60' || key === '60ghz' || key === 'wigig' || key === 'ad' || key === 'ay') return '60';
  throw new RadioFormatError('unknown Wi-Fi band', { field: 'band', value: band });
}

/**
 * Convert a Wi-Fi channel number to its centre frequency in MHz.
 * @param {number} channel
 * @param {string|number} [band]
 * @returns {number}
 */
export function wifiChannelToFrequency(channel, band = '2.4') {
  if (!Number.isInteger(channel)) {
    throw new RadioFormatError('Wi-Fi channel must be an integer', { field: 'channel', value: channel });
  }
  const chosen = normalizeWifiBand(band);
  if (chosen === '2.4') {
    if (channel === 14) return 2484;
    if (channel < 1 || channel > 13) {
      throw new RadioRangeError('2.4 GHz channels are 1-13, plus 14 at 2484 MHz', { value: channel });
    }
    return 2407 + 5 * channel;
  }
  if (chosen === '5') {
    if (!WIFI_20MHZ_CHANNELS['5'].includes(channel)) {
      throw new RadioRangeError('channel is not in the 5 GHz 20 MHz plan', { value: channel });
    }
    return 5000 + 5 * channel;
  }
  if (chosen === '6') {
    if (channel < 1 || channel > 233 || (channel - 1) % 4 !== 0) {
      throw new RadioRangeError('6 GHz 20 MHz channels are 1,5,...,233', { value: channel });
    }
    return 5950 + 5 * channel;
  }
  if (channel < 1 || channel > 6) {
    throw new RadioRangeError('60 GHz channels are 1-6', { value: channel });
  }
  return 58320 + 2160 * (channel - 1);
}

/**
 * Convert a centre frequency to a Wi-Fi channel number.
 * @param {number} value MHz
 * @param {string|number} [band]
 * @returns {number}
 */
export function wifiFrequencyToChannel(value, band = '2.4') {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RadioFormatError('frequency must be a finite number', { field: 'frequency', value });
  }
  const chosen = normalizeWifiBand(band);
  if (chosen === '60') {
    const channel = Math.round((value - 58320) / 2160) + 1;
    if (channel < 1 || channel > 6 || Math.abs(58320 + 2160 * (channel - 1) - value) > 1080) {
      throw new RadioRangeError('frequency is outside the 60 GHz plan', { value });
    }
    return channel;
  }
  if (chosen === '2.4' && Math.abs(value - 2484) <= 2.5) return 14;
  const channel = Math.round((value - BAND_BASE[chosen]) / 5);
  if (!WIFI_20MHZ_CHANNELS[chosen].includes(channel)) {
    throw new RadioRangeError('frequency is outside the Wi-Fi 20 MHz plan', { value });
  }
  const expected = chosen === '2.4' && channel === 14 ? 2484 : BAND_BASE[chosen] + 5 * channel;
  if (Math.abs(expected - value) > 2.5) {
    throw new RadioRangeError('frequency is not on the Wi-Fi channel raster', { value });
  }
  return channel;
}

/**
 * The 20 MHz channel plan for a band.
 * @param {string|number} [band]
 * @returns {ReadonlyArray<{band: string, channel: number, frequency: number, width: number}>}
 */
export function wifiChannelPlan(band = '2.4') {
  const chosen = normalizeWifiBand(band);
  const width = chosen === '60' ? 2160 : 20;
  return WIFI_20MHZ_CHANNELS[chosen].map((channel) => ({
    band: chosen,
    channel,
    frequency: wifiChannelToFrequency(channel, chosen),
    width,
  }));
}

/** Split an ascending channel list into fixed-size groups. */
function chunks(channels, size) {
  const groups = [];
  for (let i = 0; i + size <= channels.length; i += size) {
    groups.push(channels.slice(i, i + size));
  }
  return groups;
}

/**
 * 40/80/160 MHz channel groups. The 5 GHz list has a break between channel
 * 144 and 149, so its 160 MHz groups are explicit; every other plan is a
 * straightforward chunk of the 20 MHz list.
 */
const WIDE_GROUPS = Object.freeze({
  '5': Object.freeze({
    40: Object.freeze(chunks(WIFI_20MHZ_CHANNELS['5'], 2)),
    80: Object.freeze(chunks(WIFI_20MHZ_CHANNELS['5'], 4)),
    160: Object.freeze([
      Object.freeze([36, 40, 44, 48, 52, 56, 60, 64]),
      Object.freeze([100, 104, 108, 112, 116, 120, 124, 128]),
      Object.freeze([149, 153, 157, 161, 165, 169, 173, 177]),
    ]),
  }),
  '6': Object.freeze({
    40: Object.freeze(chunks(WIFI_20MHZ_CHANNELS['6'], 2)),
    80: Object.freeze(chunks(WIFI_20MHZ_CHANNELS['6'], 4)),
    160: Object.freeze(chunks(WIFI_20MHZ_CHANNELS['6'], 8)),
  }),
});

/**
 * The centre channel of a 40/80/160 MHz channel. Only the 5 GHz and 6 GHz
 * bands are supported for wide channels; 2.4 GHz 40 MHz has overlapping
 * primary-channel choices and needs the caller's primary side.
 *
 * @param {number} primary primary 20 MHz channel
 * @param {40|80|160} width MHz
 * @param {string|number} [band]
 * @returns {number}
 */
export function wifiCenterChannel(primary, width, band = '5') {
  const chosen = normalizeWifiBand(band);
  if (width === 20) return primary;
  if (width !== 40 && width !== 80 && width !== 160) {
    throw new RadioFormatError('Wi-Fi channel width must be 20, 40, 80 or 160 MHz', {
      field: 'width',
      value: width,
    });
  }
  if (chosen === '2.4' || chosen === '60') {
    throw new RadioUnsupportedError(`wide channels are not derived for the ${chosen} GHz plan`);
  }
  const groups = WIDE_GROUPS[chosen][width];
  for (const group of groups) {
    if (group.includes(primary)) {
      let sum = 0;
      for (const channel of group) sum += channel;
      return sum / group.length;
    }
  }
  throw new RadioRangeError('primary channel has no matching wide-channel group', { value: primary });
}

/**
 * Centre frequency of a 40/80/160 MHz channel.
 * @param {number} primary
 * @param {40|80|160} width
 * @param {string|number} [band]
 * @returns {number}
 */
export function wifiCenterFrequency(primary, width, band = '5') {
  const chosen = normalizeWifiBand(band);
  const center = wifiCenterChannel(primary, width, chosen);
  return BAND_BASE[chosen] + 5 * center;
}

/** Wi-Fi generation names and the bands each one uses. */
export const WIFI_GENERATIONS = Object.freeze([
  Object.freeze({ id: 1, name: 'Wi-Fi 1', ieee: '802.11b', bands: Object.freeze(['2.4']) }),
  Object.freeze({ id: 2, name: 'Wi-Fi 2', ieee: '802.11a', bands: Object.freeze(['5']) }),
  Object.freeze({ id: 3, name: 'Wi-Fi 3', ieee: '802.11g', bands: Object.freeze(['2.4']) }),
  Object.freeze({ id: 4, name: 'Wi-Fi 4', ieee: '802.11n', bands: Object.freeze(['2.4', '5']) }),
  Object.freeze({ id: 5, name: 'Wi-Fi 5', ieee: '802.11ac', bands: Object.freeze(['5']) }),
  Object.freeze({ id: 6, name: 'Wi-Fi 6', ieee: '802.11ax', bands: Object.freeze(['2.4', '5', '6']) }),
  Object.freeze({ id: 6, name: 'Wi-Fi 6E', ieee: '802.11ax', bands: Object.freeze(['6']) }),
  Object.freeze({ id: 7, name: 'Wi-Fi 7', ieee: '802.11be', bands: Object.freeze(['2.4', '5', '6']) }),
]);

/**
 * Wi-Fi band that contains a frequency, using the published band edges.
 * @param {number} value MHz
 * @returns {string|null}
 */
export function wifiBandForFrequency(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RadioFormatError('frequency must be a finite number', { field: 'frequency', value });
  }
  if (value >= 2400 && value <= 2500) return '2.4';
  if (value >= 5150 && value < 5925) return '5';
  if (value >= 5925 && value <= 7125) return '6';
  if (value >= 57000 && value <= 71000) return '60';
  return null;
}
