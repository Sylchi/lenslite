/**
 * OFDM numerologies and frame arithmetic for LTE and 5G NR.
 *
 * OFDM splits a wideband channel into narrow subcarriers spaced Δf apart. One
 * symbol lasts T = 1/Δf and a cyclic prefix of length T_cp is copied from the
 * end of each symbol to the front, so the receiver can absorb delay spread.
 * The useful symbol rate is therefore 1/(T + T_cp) and the efficiency is
 * T/(T + T_cp).
 *
 * LTE fixes Δf = 15 kHz and scales the FFT with the channel bandwidth. NR makes
 * Δf a parameter: Δf = 15 kHz · 2^μ, with μ = 0..6.
 */

import { PhyRangeError } from '../errors.js';
import { bitsPerSymbol } from './modulation.js';
import { finite, inRange, integer, integerInRange, positive } from './validate.js';

/** LTE subcarrier spacing, Hz. */
export const LTE_SUBCARRIER_SPACING_HZ = 15000;

/** LTE resource block: 12 subcarriers. */
export const LTE_SUBCARRIERS_PER_RB = 12;

/** LTE OFDM symbols per 0.5 ms slot with normal cyclic prefix. */
export const LTE_SYMBOLS_PER_SLOT = 7;

/** LTE symbols per 1 ms subframe with normal cyclic prefix. */
export const LTE_SYMBOLS_PER_SUBFRAME = 14;

/**
 * LTE channel bandwidths and their FFT/sample-rate pairs.
 * `resourceBlocks` is the transmission bandwidth in RBs.
 */
export const LTE_BANDWIDTHS = Object.freeze([
  Object.freeze({ channelBandwidthMhz: 1.4, fftSize: 128, sampleRateHz: 1.92e6, resourceBlocks: 6, occupiedSubcarriers: 72 }),
  Object.freeze({ channelBandwidthMhz: 3, fftSize: 256, sampleRateHz: 3.84e6, resourceBlocks: 15, occupiedSubcarriers: 180 }),
  Object.freeze({ channelBandwidthMhz: 5, fftSize: 512, sampleRateHz: 7.68e6, resourceBlocks: 25, occupiedSubcarriers: 300 }),
  Object.freeze({ channelBandwidthMhz: 10, fftSize: 1024, sampleRateHz: 15.36e6, resourceBlocks: 50, occupiedSubcarriers: 600 }),
  Object.freeze({ channelBandwidthMhz: 15, fftSize: 1536, sampleRateHz: 23.04e6, resourceBlocks: 75, occupiedSubcarriers: 900 }),
  Object.freeze({ channelBandwidthMhz: 20, fftSize: 2048, sampleRateHz: 30.72e6, resourceBlocks: 100, occupiedSubcarriers: 1200 }),
]);

/** Normal cyclic prefix lengths in LTE, microseconds. */
export const LTE_CP_NORMAL_US = Object.freeze({ short: 4.6875, long: 5.2083 });

/**
 * LTE numerology for a channel bandwidth.
 * @param {number} channelBandwidthMhz
 * @returns {{
 *   channelBandwidthMhz: number, fftSize: number, sampleRateHz: number,
 *   resourceBlocks: number, occupiedSubcarriers: number,
 *   subcarrierSpacingHz: number, symbolDurationUs: number,
 *   resourceBlockHz: number, slotDurationMs: number, subframeDurationMs: number,
 *   symbolsPerSlot: number, symbolsPerSubframe: number,
 *   cpShortUs: number, cpLongUs: number,
 *   cpShortSamples: number, cpLongSamples: number
 * }}
 */
export function lteNumerology(channelBandwidthMhz) {
  const entry = LTE_BANDWIDTHS.find((row) => row.channelBandwidthMhz === channelBandwidthMhz);
  if (!entry) {
    throw new PhyRangeError('unknown LTE channel bandwidth', {
      field: 'channelBandwidthMhz',
      value: channelBandwidthMhz,
    });
  }
  const symbolDurationUs = 1e6 / LTE_SUBCARRIER_SPACING_HZ;
  return Object.freeze({
    ...entry,
    subcarrierSpacingHz: LTE_SUBCARRIER_SPACING_HZ,
    symbolDurationUs,
    resourceBlockHz: LTE_SUBCARRIER_SPACING_HZ * LTE_SUBCARRIERS_PER_RB,
    slotDurationMs: 0.5,
    subframeDurationMs: 1,
    symbolsPerSlot: LTE_SYMBOLS_PER_SLOT,
    symbolsPerSubframe: LTE_SYMBOLS_PER_SUBFRAME,
    cpShortUs: LTE_CP_NORMAL_US.short,
    cpLongUs: LTE_CP_NORMAL_US.long,
    cpShortSamples: Math.round((LTE_CP_NORMAL_US.short * 1e-6) * entry.sampleRateHz),
    cpLongSamples: Math.round((LTE_CP_NORMAL_US.long * 1e-6) * entry.sampleRateHz),
  });
}

/**
 * Peak LTE throughput from resource elements.
 *
 * A 1 ms subframe has `resourceBlocks × 12 × 14` resource elements. `overhead`
 * removes the share used by reference signals, control and synchronisation.
 *
 * @param {{channelBandwidthMhz: number, scheme?: string, layers?: number,
 *   overhead?: number}} options
 * @returns {number} bits/s
 */
export function ltePeakThroughputBps(options) {
  const numerology = lteNumerology(options.channelBandwidthMhz);
  const scheme = options.scheme ?? '64qam';
  const layers = integerInRange(options.layers ?? 1, 1, 8, 'layers');
  const overhead = inRange(options.overhead ?? 0.14, 0, 0.95, 'overhead');
  const resourceElements = numerology.resourceBlocks * LTE_SUBCARRIERS_PER_RB *
    LTE_SYMBOLS_PER_SUBFRAME;
  return resourceElements * bitsPerSymbol(scheme) * layers * (1 - overhead) * 1000;
}

/**
 * Number of resource elements in one LTE subframe.
 * @param {number} channelBandwidthMhz
 * @returns {number}
 */
export function lteResourceElementsPerSubframe(channelBandwidthMhz) {
  return lteNumerology(channelBandwidthMhz).resourceBlocks *
    LTE_SUBCARRIERS_PER_RB * LTE_SYMBOLS_PER_SUBFRAME;
}

/**
 * NR numerology for a subcarrier-spacing index μ.
 * @param {number} mu
 * @returns {{
 *   mu: number, subcarrierSpacingHz: number, symbolDurationS: number,
 *   cpNormalS: number, cpExtendedS: number, slotDurationS: number,
 *   slotsPerSubframe: number, slotsPerFrame: number, symbolsPerSlot: number,
 *   resourceBlockHz: number
 * }}
 */
export function nrNumerology(mu) {
  integerInRange(mu, 0, 6, 'mu');
  const subcarrierSpacingHz = LTE_SUBCARRIER_SPACING_HZ * 2 ** mu;
  const symbolDurationS = 1 / subcarrierSpacingHz;
  return Object.freeze({
    mu,
    subcarrierSpacingHz,
    symbolDurationS,
    cpNormalS: symbolDurationS * (144 / 2048),
    cpExtendedS: symbolDurationS * (512 / 2048),
    slotDurationS: 1e-3 / 2 ** mu,
    slotsPerSubframe: 2 ** mu,
    slotsPerFrame: 10 * 2 ** mu,
    symbolsPerSlot: 14,
    resourceBlockHz: subcarrierSpacingHz * LTE_SUBCARRIERS_PER_RB,
  });
}

/**
 * NR transmission bandwidth for a number of resource blocks.
 * @param {number} mu
 * @param {number} resourceBlocks
 * @returns {number} Hz
 */
export function nrTransmissionBandwidthHz(mu, resourceBlocks) {
  return nrNumerology(mu).resourceBlockHz * integer(resourceBlocks, 'resourceBlocks');
}

/**
 * Peak NR throughput for a slot allocation.
 * @param {{mu: number, resourceBlocks: number, scheme?: string,
 *   layers?: number, overhead?: number}} options
 * @returns {number} bits/s
 */
export function nrPeakThroughputBps(options) {
  const numerology = nrNumerology(options.mu);
  const scheme = options.scheme ?? '256qam';
  const resourceBlocks = integer(options.resourceBlocks, 'resourceBlocks');
  if (resourceBlocks <= 0) {
    throw new PhyRangeError('resourceBlocks must be greater than zero', {
      field: 'resourceBlocks',
      value: resourceBlocks,
    });
  }
  const layers = integerInRange(options.layers ?? 1, 1, 8, 'layers');
  const overhead = inRange(options.overhead ?? 0, 0, 0.95, 'overhead');
  const bitsPerSlot = resourceBlocks * LTE_SUBCARRIERS_PER_RB *
    numerology.symbolsPerSlot * bitsPerSymbol(scheme) * layers * (1 - overhead);
  return bitsPerSlot / numerology.slotDurationS;
}

/**
 * Samples in one NR slot at a given FFT size.
 * @param {{mu: number, fftSize: number}} options
 * @returns {number}
 */
export function nrSamplesPerSlot(options) {
  const numerology = nrNumerology(options.mu);
  const fftSize = integerInRange(options.fftSize, 1, 1e9, 'fftSize');
  return (numerology.slotDurationS * fftSize) / numerology.symbolDurationS;
}

/**
 * OFDM useful symbol duration, T = 1/Δf.
 * @param {number} subcarrierSpacingHz
 * @returns {number} seconds
 */
export function ofdmSymbolDurationS(subcarrierSpacingHz) {
  return 1 / positive(subcarrierSpacingHz, 'subcarrierSpacingHz');
}

/**
 * Sample rate for an FFT size: f_s = N_FFT Δf.
 * @param {number} fftSize
 * @param {number} subcarrierSpacingHz
 * @returns {number} samples/s
 */
export function ofdmSampleRateHz(fftSize, subcarrierSpacingHz) {
  return integerInRange(fftSize, 1, 1e9, 'fftSize') *
    positive(subcarrierSpacingHz, 'subcarrierSpacingHz');
}

/**
 * Cyclic-prefix overhead as a fraction of the full symbol period:
 *   T_cp / (T + T_cp).
 * @param {number} cpDurationS
 * @param {number} symbolDurationS
 * @returns {number}
 */
export function cpOverheadFraction(cpDurationS, symbolDurationS) {
  const cp = positive(cpDurationS, 'cpDurationS');
  const symbol = positive(symbolDurationS, 'symbolDurationS');
  return cp / (symbol + cp);
}

/**
 * Useful OFDM symbol rate including the cyclic prefix.
 * @param {number} subcarrierSpacingHz
 * @param {number} cpDurationS
 * @returns {number} symbols/s
 */
export function ofdmSymbolRateHz(subcarrierSpacingHz, cpDurationS) {
  return 1 / (ofdmSymbolDurationS(subcarrierSpacingHz) +
    positive(cpDurationS, 'cpDurationS'));
}

/**
 * Throughput of a generic OFDM allocation.
 * @param {{fftSize: number, usedSubcarriers: number, scheme: string,
 *   subcarrierSpacingHz: number, cpDurationS: number, overhead?: number}} options
 * @returns {number} bits/s
 */
export function ofdmThroughputBps(options) {
  const used = integerInRange(options.usedSubcarriers, 1, options.fftSize, 'usedSubcarriers');
  const overhead = inRange(options.overhead ?? 0, 0, 0.95, 'overhead');
  const bits = used * bitsPerSymbol(options.scheme) * (1 - overhead);
  return bits * ofdmSymbolRateHz(options.subcarrierSpacingHz, options.cpDurationS);
}

/**
 * Baseband frequency of an FFT bin (SCS-spaced subcarrier).
 * @param {number} bin
 * @param {number} subcarrierSpacingHz
 * @returns {number} Hz
 */
export function ofdmSubcarrierFrequencyHz(bin, subcarrierSpacingHz) {
  return integer(bin, 'bin') * positive(subcarrierSpacingHz, 'subcarrierSpacingHz');
}

/**
 * Worst-case OFDM peak-to-average power ratio when every subcarrier aligns:
 *   PAPR_max = 10 log10(N).
 * Real signals are several dB below this bound.
 * @param {number} subcarriers
 * @returns {number} dB
 */
export function paprBoundDb(subcarriers) {
  return 10 * Math.log10(integerInRange(subcarriers, 1, 1e9, 'subcarriers'));
}

/**
 * Spectral efficiency of an OFDM link in bits/s/Hz.
 * @param {{usedSubcarriers: number, fftSize: number, scheme: string,
 *   cpDurationS: number, subcarrierSpacingHz: number}} options
 * @returns {number} bits/s/Hz
 */
export function ofdmSpectralEfficiency(options) {
  const symbol = ofdmSymbolDurationS(options.subcarrierSpacingHz);
  const cp = finite(options.cpDurationS, 'cpDurationS');
  if (cp <= 0) {
    throw new PhyRangeError('cpDurationS must be greater than zero', {
      field: 'cpDurationS',
      value: cp,
    });
  }
  const fftSize = integerInRange(options.fftSize, 1, 1e9, 'fftSize');
  const used = integerInRange(options.usedSubcarriers, 1, fftSize, 'usedSubcarriers');
  return (used / fftSize) * bitsPerSymbol(options.scheme) *
    (symbol / (symbol + cp));
}
