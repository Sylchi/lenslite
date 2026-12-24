/**
 * Bluetooth channel plans.
 *
 * Bluetooth Classic (BR/EDR) has 79 channels at 1 MHz spacing starting at
 * 2402 MHz. Bluetooth Low Energy has 40 channels at 2 MHz spacing in the same
 * band; three of them are advertising channels (37/38/39 at 2402/2426/2480)
 * and the remaining 37 are data channels, which skip 2426 MHz.
 */

import { RadioFormatError, RadioRangeError } from '../errors.js';

/** Bluetooth Classic channel count. */
export const BR_EDR_CHANNEL_COUNT = 79;
/** Bluetooth Low Energy channel count, advertising included. */
export const BLE_CHANNEL_COUNT = 40;
/** Bluetooth BR/EDR channel 0 centre frequency. */
export const BR_EDR_BASE_FREQUENCY = 2402;

/** BLE advertising channel numbers and frequencies. */
export const BLE_ADVERTISING_CHANNELS = Object.freeze([
  Object.freeze({ channel: 37, frequency: 2402 }),
  Object.freeze({ channel: 38, frequency: 2426 }),
  Object.freeze({ channel: 39, frequency: 2480 }),
]);

/**
 * Convert a Bluetooth Classic RF channel index to MHz.
 * @param {number} channel 0-78
 * @returns {number}
 */
export function brEdrChannelToFrequency(channel) {
  if (!Number.isInteger(channel)) {
    throw new RadioFormatError('Bluetooth channel must be an integer', { field: 'channel', value: channel });
  }
  if (channel < 0 || channel >= BR_EDR_CHANNEL_COUNT) {
    throw new RadioRangeError(`Bluetooth Classic channels are 0-${BR_EDR_CHANNEL_COUNT - 1}`, { value: channel });
  }
  return BR_EDR_BASE_FREQUENCY + channel;
}

/**
 * Convert a Bluetooth Classic frequency to its RF channel index.
 * @param {number} value MHz
 * @returns {number}
 */
export function brEdrFrequencyToChannel(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RadioFormatError('frequency must be a finite number', { field: 'frequency', value });
  }
  const channel = Math.round(value - BR_EDR_BASE_FREQUENCY);
  if (channel < 0 || channel >= BR_EDR_CHANNEL_COUNT || Math.abs(value - (BR_EDR_BASE_FREQUENCY + channel)) > 0.5) {
    throw new RadioRangeError('frequency is outside the Bluetooth Classic plan', { value });
  }
  return channel;
}

/**
 * Convert a BLE channel index (0-39) to MHz. 37, 38 and 39 are the
 * advertising channels; data channels 0-36 skip the 2426 MHz advertising
 * frequency.
 * @param {number} channel
 * @returns {number}
 */
export function bleChannelToFrequency(channel) {
  if (!Number.isInteger(channel)) {
    throw new RadioFormatError('BLE channel must be an integer', { field: 'channel', value: channel });
  }
  if (channel === 37) return 2402;
  if (channel === 38) return 2426;
  if (channel === 39) return 2480;
  if (channel < 0 || channel > 36) {
    throw new RadioRangeError(`BLE channels are 0-${BLE_CHANNEL_COUNT - 1}`, { value: channel });
  }
  return 2404 + 2 * channel + (channel >= 11 ? 2 : 0);
}

/**
 * Convert a BLE frequency to its channel index.
 * @param {number} value MHz
 * @returns {number}
 */
export function bleFrequencyToChannel(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RadioFormatError('frequency must be a finite number', { field: 'frequency', value });
  }
  if (value === 2402) return 37;
  if (value === 2426) return 38;
  if (value === 2480) return 39;
  if (value >= 2404 && value <= 2478 && value % 2 === 0) {
    const raw = (value - 2404) / 2;
    return raw <= 10 ? raw : raw - 1;
  }
  throw new RadioRangeError('frequency is outside the BLE channel plan', { value });
}

/**
 * BLE data channels (0-36) and their frequencies.
 * @returns {ReadonlyArray<{channel: number, frequency: number}>}
 */
export function bleDataChannels() {
  const channels = [];
  for (let channel = 0; channel <= 36; channel++) {
    channels.push({ channel, frequency: bleChannelToFrequency(channel) });
  }
  return channels;
}

/**
 * BLE PHY modes and their nominal bit rates.
 */
export const BLE_PHYS = Object.freeze([
  Object.freeze({ id: 'le-1m', name: 'LE 1M', bitRate: 1_000_000, coded: false }),
  Object.freeze({ id: 'le-2m', name: 'LE 2M', bitRate: 2_000_000, coded: false }),
  Object.freeze({ id: 'le-coded', name: 'LE Coded', bitRate: 1_000_000, coded: true, coding: 'S=8 (125 kbit/s), S=2 (500 kbit/s)' }),
]);

/**
 * Core specification versions. The feature column is a short label, not a
 * complete capability list.
 */
export const BLUETOOTH_VERSIONS = Object.freeze([
  Object.freeze({ version: '1.0', features: 'Basic rate' }),
  Object.freeze({ version: '1.1', features: 'IEEE 802.15.1-2002' }),
  Object.freeze({ version: '1.2', features: 'Adaptive frequency hopping, eSCO' }),
  Object.freeze({ version: '2.0', features: 'EDR' }),
  Object.freeze({ version: '2.1', features: 'Secure Simple Pairing' }),
  Object.freeze({ version: '3.0', features: 'High Speed (802.11 AMP)' }),
  Object.freeze({ version: '4.0', features: 'Bluetooth Low Energy' }),
  Object.freeze({ version: '4.1', features: 'BLE dual-mode improvements' }),
  Object.freeze({ version: '4.2', features: 'BLE data length extension, privacy' }),
  Object.freeze({ version: '5.0', features: 'LE 2M, LE Coded, extended advertising' }),
  Object.freeze({ version: '5.1', features: 'Angle of arrival/departure' }),
  Object.freeze({ version: '5.2', features: 'LE Audio, isochronous channels' }),
  Object.freeze({ version: '5.3', features: 'Connection subrating, channel classification' }),
  Object.freeze({ version: '5.4', features: 'PAwR, encrypted advertising data' }),
  Object.freeze({ version: '6.0', features: 'Channel sounding, decision-based advertising filtering' }),
]);

/**
 * The Bluetooth band that contains a frequency, or null.
 * @param {number} value MHz
 * @returns {'2.4'|null}
 */
export function bluetoothBandForFrequency(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RadioFormatError('frequency must be a finite number', { field: 'frequency', value });
  }
  return value >= 2400 && value <= 2483.5 ? '2.4' : null;
}
