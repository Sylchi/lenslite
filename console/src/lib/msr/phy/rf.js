/**
 * RF arithmetic: wavelengths, link budgets, noise, capacity and the classic
 * propagation models.
 *
 * All public functions take SI units (Hz, m, W, bps) and return dB where the
 * name says dB. The published empirical models keep their native units
 * (`frequencyMHz`, `distanceKm`) in the signature so the formulas match the
 * source equations verbatim.
 */

import { PhyFormatError, PhyRangeError } from '../errors.js';
import {
  REFERENCE_TEMPERATURE_K,
  thermalNoiseDbm,
  thermalNoiseWatts,
} from './units.js';
import { finite, inRange, positive } from './validate.js';

/** Speed of light in vacuum, m/s. */
export const SPEED_OF_LIGHT_MPS = 299792458;

/**
 * Free-space wavelength, λ = c / f.
 * @param {number} frequencyHz
 * @returns {number} metres
 */
export function wavelengthM(frequencyHz) {
  return SPEED_OF_LIGHT_MPS / positive(frequencyHz, 'frequencyHz');
}

/**
 * Free-space path loss.
 *
 *   PL = 20 log10(4 π d / λ) = 32.44 + 20 log10(f_MHz) + 20 log10(d_km)
 *
 * @param {number} frequencyHz
 * @param {number} distanceM
 * @returns {number} dB
 */
export function freeSpacePathLossDb(frequencyHz, distanceM) {
  const distance = positive(distanceM, 'distanceM');
  const lambda = wavelengthM(frequencyHz);
  return 20 * Math.log10((4 * Math.PI * distance) / lambda);
}

/**
 * Effective isotropic radiated power: P_tx + G_tx.
 * @param {number} txPowerDbm
 * @param {number} [txGainDbi]
 * @returns {number} dBm
 */
export function eirpDbm(txPowerDbm, txGainDbi = 0) {
  return finite(txPowerDbm, 'txPowerDbm') + finite(txGainDbi, 'txGainDbi');
}

/**
 * Received power from a free-space link.
 *
 *   P_rx = P_tx + G_tx + G_rx - L_feed - PL(d)
 *
 * @param {{txPowerDbm: number, txGainDbi?: number, rxGainDbi?: number,
 *   frequencyHz: number, distanceM: number, lossesDb?: number}} link
 * @returns {number} dBm
 */
export function receivedPowerDbm(link) {
  const losses = finite(link.lossesDb ?? 0, 'lossesDb');
  return eirpDbm(link.txPowerDbm, link.txGainDbi ?? 0) +
    finite(link.rxGainDbi ?? 0, 'rxGainDbi') - losses -
    freeSpacePathLossDb(link.frequencyHz, link.distanceM);
}

/**
 * Link margin above a receiver sensitivity.
 * @param {number} receivedPowerDbm
 * @param {number} sensitivityDbm
 * @returns {number} dB
 */
export function linkMarginDb(receivedPowerDbm, sensitivityDbm) {
  return finite(receivedPowerDbm, 'receivedPowerDbm') - finite(sensitivityDbm, 'sensitivityDbm');
}

/**
 * Noise power spectral density, N0 = k T, in dBm/Hz.
 * @param {number} [temperatureK]
 * @returns {number} dBm/Hz
 */
export function noiseSpectralDensityDbmPerHz(temperatureK = REFERENCE_TEMPERATURE_K) {
  return thermalNoiseDbm(1, temperatureK);
}

/**
 * Noise power in a bandwidth, including a receiver noise figure.
 * @param {number} bandwidthHz
 * @param {{temperatureK?: number, noiseFigureDb?: number}} [options]
 * @returns {number} dBm
 */
export function noisePowerDbm(bandwidthHz, options = {}) {
  const temperatureK = options.temperatureK ?? REFERENCE_TEMPERATURE_K;
  const noiseFigureDb = options.noiseFigureDb ?? 0;
  return thermalNoiseDbm(bandwidthHz, temperatureK) + finite(noiseFigureDb, 'noiseFigureDb');
}

/**
 * Noise power in a bandwidth in watts.
 * @param {number} bandwidthHz
 * @param {{temperatureK?: number, noiseFigureDb?: number}} [options]
 * @returns {number} W
 */
export function noisePowerWatts(bandwidthHz, options = {}) {
  const noiseFigureDb = options.noiseFigureDb ?? 0;
  return thermalNoiseWatts(bandwidthHz, options.temperatureK) * 10 ** (noiseFigureDb / 10);
}

/**
 * Signal-to-noise ratio from two dBm levels.
 * @param {number} signalDbm
 * @param {number} noiseDbm
 * @returns {number} dB
 */
export function snrDb(signalDbm, noiseDbm) {
  return finite(signalDbm, 'signalDbm') - finite(noiseDbm, 'noiseDbm');
}

/**
 * Shannon capacity of an AWGN channel with a real-valued signal:
 *
 *   C = B log2(1 + SNR)
 *
 * @param {number} bandwidthHz
 * @param {number} snrDb
 * @returns {number} bits/s
 */
export function shannonCapacityBps(bandwidthHz, snrDb) {
  return positive(bandwidthHz, 'bandwidthHz') *
    Math.log2(1 + 10 ** (finite(snrDb, 'snrDb') / 10));
}

/**
 * Shannon spectral efficiency, log2(1 + SNR).
 * @param {number} snrDb
 * @returns {number} bits/s/Hz
 */
export function shannonSpectralEfficiencyBpsPerHz(snrDb) {
  return Math.log2(1 + 10 ** (finite(snrDb, 'snrDb') / 10));
}

/**
 * SNR needed for a target spectral efficiency: SNR = 2^(R/B) - 1.
 * @param {number} bpsPerHz
 * @returns {number} dB
 */
export function snrDbForSpectralEfficiency(bpsPerHz) {
  return 10 * Math.log10(2 ** positive(bpsPerHz, 'bpsPerHz') - 1);
}

/**
 * Convert SNR in a noise bandwidth to Eb/N0.
 *
 *   E_b/N_0 = S/N - 10 log10(R_b / B)
 *
 * @param {{snrDb: number, bitRateBps: number, bandwidthHz: number}} options
 * @returns {number} dB
 */
export function ebN0Db(options) {
  return finite(options.snrDb, 'snrDb') -
    10 * Math.log10(positive(options.bitRateBps, 'bitRateBps') /
      positive(options.bandwidthHz, 'bandwidthHz'));
}

/**
 * Convert Eb/N0 to SNR in a noise bandwidth.
 * @param {{ebN0Db: number, bitRateBps: number, bandwidthHz: number}} options
 * @returns {number} dB
 */
export function snrDbFromEbN0(options) {
  return finite(options.ebN0Db, 'ebN0Db') +
    10 * Math.log10(positive(options.bitRateBps, 'bitRateBps') /
      positive(options.bandwidthHz, 'bandwidthHz'));
}

/**
 * Carrier-to-noise-density ratio, C/N0 = SNR + 10 log10(B).
 * @param {{signalDbm: number, noiseDbm: number, bandwidthHz: number}} options
 * @returns {number} dB-Hz
 */
export function carrierToNoiseDensityDb(options) {
  return snrDb(options.signalDbm, options.noiseDbm) +
    10 * Math.log10(positive(options.bandwidthHz, 'bandwidthHz'));
}

/**
 * SNR in a bandwidth from C/N0.
 * @param {number} cNo0DbHz
 * @param {number} bandwidthHz
 * @returns {number} dB
 */
export function snrDbFromCarrierToNoiseDensity(cNo0DbHz, bandwidthHz) {
  return finite(cNo0DbHz, 'cNo0DbHz') -
    10 * Math.log10(positive(bandwidthHz, 'bandwidthHz'));
}

/**
 * Doppler shift, f_d = v f cos(θ) / c.
 * @param {{velocityMps: number, frequencyHz: number, angleRad?: number}} options
 * @returns {number} Hz
 */
export function dopplerShiftHz(options) {
  return (finite(options.velocityMps, 'velocityMps') *
    positive(options.frequencyHz, 'frequencyHz') *
    Math.cos(finite(options.angleRad ?? 0, 'angleRad'))) / SPEED_OF_LIGHT_MPS;
}

/**
 * Two-ray ground-reflection breakpoint, d_bp = 4 π h_t h_r / λ.
 * @param {number} txHeightM
 * @param {number} rxHeightM
 * @param {number} frequencyHz
 * @returns {number} metres
 */
export function twoRayBreakpointM(txHeightM, rxHeightM, frequencyHz) {
  return (4 * Math.PI * positive(txHeightM, 'txHeightM') *
    positive(rxHeightM, 'rxHeightM')) / wavelengthM(frequencyHz);
}

/**
 * Two-ray ground-reflection path loss beyond the breakpoint.
 *
 *   P_r = P_t G_t G_r (h_t h_r)^2 / d^4
 *
 * so the loss is 40 log10(d) - 20 log10(h_t) - 20 log10(h_r) - G_t - G_r.
 * Heights and distance share a unit; gain is in dBi.
 *
 * @param {{distanceM: number, txHeightM: number, rxHeightM: number,
 *   txGainDbi?: number, rxGainDbi?: number}} options
 * @returns {number} dB
 */
export function twoRayPathLossDb(options) {
  return 40 * Math.log10(positive(options.distanceM, 'distanceM')) -
    20 * Math.log10(positive(options.txHeightM, 'txHeightM')) -
    20 * Math.log10(positive(options.rxHeightM, 'rxHeightM')) -
    finite(options.txGainDbi ?? 0, 'txGainDbi') -
    finite(options.rxGainDbi ?? 0, 'rxGainDbi');
}

/**
 * Log-distance path loss: PL(d) = PL(d0) + 10 n log10(d/d0).
 * @param {{referenceDistanceM: number, distanceM: number,
 *   referenceLossDb: number, exponent?: number}} options
 * @returns {number} dB
 */
export function logDistancePathLossDb(options) {
  const exponent = finite(options.exponent ?? 3.5, 'exponent');
  if (exponent <= 0) {
    throw new PhyRangeError('exponent must be greater than zero', {
      field: 'exponent',
      value: exponent,
    });
  }
  return finite(options.referenceLossDb, 'referenceLossDb') +
    10 * exponent * Math.log10(
      positive(options.distanceM, 'distanceM') /
      positive(options.referenceDistanceM, 'referenceDistanceM'),
    );
}

/**
 * Fit the path-loss exponent between two measurements.
 * @param {{distance1M: number, loss1Db: number, distance2M: number, loss2Db: number}} options
 * @returns {number}
 */
export function pathLossExponent(options) {
  return (finite(options.loss2Db, 'loss2Db') - finite(options.loss1Db, 'loss1Db')) /
    (10 * Math.log10(positive(options.distance2M, 'distance2M') /
      positive(options.distance1M, 'distance1M')));
}

/**
 * Mobile-antenna height correction for the Okumura-Hata family.
 *
 * Medium/small city:
 *   a(h_m) = (1.1 log10 f - 0.7) h_m - (1.56 log10 f - 0.8)
 *
 * Large city (the 400 MHz-and-above branch):
 *   a(h_m) = 3.2 (log10(11.75 h_m))^2 - 4.97
 *
 * @param {number} frequencyMHz
 * @param {number} mobileHeightM
 * @param {'medium'|'large'} [city]
 * @returns {number} dB
 */
export function hataMobileCorrectionDb(frequencyMHz, mobileHeightM, city = 'medium') {
  const f = positive(frequencyMHz, 'frequencyMHz');
  const hm = positive(mobileHeightM, 'mobileHeightM');
  if (city === 'large') return 3.2 * Math.log10(11.75 * hm) ** 2 - 4.97;
  if (city !== 'medium') {
    throw new PhyFormatError('city must be "medium" or "large"', { field: 'city', value: city });
  }
  return (1.1 * Math.log10(f) - 0.7) * hm - (1.56 * Math.log10(f) - 0.8);
}

/**
 * Okumura-Hata path loss for 150-1500 MHz macro cells.
 *
 * Urban:
 *   PL = 69.55 + 26.16 log10 f - 13.82 log10 h_b - a(h_m)
 *        + (44.9 - 6.55 log10 h_b) log10 d
 *
 * Suburban subtracts 2 (log10(f/28))^2 + 5.4 and open/rural subtracts
 * 4.78 (log10 f)^2 - 18.33 log10 f + 40.94.
 *
 * @param {{frequencyMHz: number, baseHeightM: number, mobileHeightM: number,
 *   distanceKm: number, environment?: 'urban'|'suburban'|'open',
 *   city?: 'medium'|'large'}} options
 * @returns {number} dB
 */
export function hataPathLossDb(options) {
  const f = inRange(options.frequencyMHz, 150, 1500, 'frequencyMHz');
  const hb = inRange(options.baseHeightM, 30, 200, 'baseHeightM');
  const hm = inRange(options.mobileHeightM, 1, 10, 'mobileHeightM');
  const d = inRange(options.distanceKm, 1, 20, 'distanceKm');
  const environment = options.environment ?? 'urban';
  const a = hataMobileCorrectionDb(f, hm, options.city ?? 'medium');
  const urban = 69.55 + 26.16 * Math.log10(f) - 13.82 * Math.log10(hb) - a +
    (44.9 - 6.55 * Math.log10(hb)) * Math.log10(d);
  if (environment === 'urban') return urban;
  if (environment === 'suburban') {
    return urban - 2 * Math.log10(f / 28) ** 2 - 5.4;
  }
  if (environment === 'open') {
    return urban - 4.78 * Math.log10(f) ** 2 + 18.33 * Math.log10(f) - 40.94;
  }
  throw new PhyFormatError('environment must be "urban", "suburban" or "open"', {
    field: 'environment',
    value: environment,
  });
}

/**
 * COST-231 Hata path loss for 1500-2000 MHz:
 *
 *   PL = 46.3 + 33.9 log10 f - 13.82 log10 h_b - a(h_m)
 *        + (44.9 - 6.55 log10 h_b) log10 d + C_m
 *
 * C_m is 3 dB for metropolitan centres and 0 dB for medium cities.
 *
 * @param {{frequencyMHz: number, baseHeightM: number, mobileHeightM: number,
 *   distanceKm: number, environment?: 'metro'|'medium'}} options
 * @returns {number} dB
 */
export function cost231HataPathLossDb(options) {
  const f = inRange(options.frequencyMHz, 1500, 2000, 'frequencyMHz');
  const hb = inRange(options.baseHeightM, 30, 200, 'baseHeightM');
  const hm = inRange(options.mobileHeightM, 1, 10, 'mobileHeightM');
  const d = inRange(options.distanceKm, 1, 20, 'distanceKm');
  const environment = options.environment ?? 'medium';
  if (environment !== 'metro' && environment !== 'medium') {
    throw new PhyFormatError('environment must be "metro" or "medium"', {
      field: 'environment',
      value: environment,
    });
  }
  const cm = environment === 'metro' ? 3 : 0;
  return 46.3 + 33.9 * Math.log10(f) - 13.82 * Math.log10(hb) -
    hataMobileCorrectionDb(f, hm, 'medium') +
    (44.9 - 6.55 * Math.log10(hb)) * Math.log10(d) + cm;
}

/**
 * First Fresnel-zone radius at a point between two antennas:
 *   r = sqrt(λ d1 d2 / (d1 + d2)).
 * @param {{distance1M: number, distance2M: number, frequencyHz: number}} options
 * @returns {number} metres
 */
export function fresnelRadiusM(options) {
  const d1 = positive(options.distance1M, 'distance1M');
  const d2 = positive(options.distance2M, 'distance2M');
  return Math.sqrt(wavelengthM(options.frequencyHz) * d1 * d2 / (d1 + d2));
}

/**
 * Knife-edge diffraction parameter:
 *   v = h sqrt(2/λ (1/d1 + 1/d2)).
 * A positive h means the obstacle rises above the line of sight.
 * @param {{obstructionHeightM: number, distance1M: number, distance2M: number,
 *   frequencyHz: number}} options
 * @returns {number}
 */
export function knifeEdgeParameter(options) {
  const d1 = positive(options.distance1M, 'distance1M');
  const d2 = positive(options.distance2M, 'distance2M');
  return finite(options.obstructionHeightM, 'obstructionHeightM') *
    Math.sqrt((2 / wavelengthM(options.frequencyHz)) * (1 / d1 + 1 / d2));
}

/**
 * ITU-R P.526 knife-edge diffraction loss:
 *
 *   J(v) = 6.9 + 20 log10( sqrt((v - 0.1)^2 + 1) + v - 0.1 )
 *
 * valid for v > -0.78; J(0) is about 6.03 dB.
 * @param {number} v
 * @returns {number} dB
 */
export function knifeEdgeLossDb(v) {
  const value = finite(v, 'v');
  if (value <= -0.78) {
    throw new PhyRangeError('knife-edge parameter must be greater than -0.78', {
      field: 'v',
      value,
    });
  }
  return 6.9 + 20 * Math.log10(
    Math.sqrt((value - 0.1) ** 2 + 1) + value - 0.1,
  );
}

/**
 * Effective aperture of an antenna: A_e = G λ^2 / (4 π).
 * @param {number} gainDbi
 * @param {number} frequencyHz
 * @returns {number} m^2
 */
export function antennaApertureM2(gainDbi, frequencyHz) {
  const gain = 10 ** (finite(gainDbi, 'gainDbi') / 10);
  return (gain * wavelengthM(frequencyHz) ** 2) / (4 * Math.PI);
}

/**
 * Gain for an effective aperture: G = 4 π A_e / λ^2.
 * @param {number} apertureM2
 * @param {number} frequencyHz
 * @returns {number} dBi
 */
export function antennaGainDbiFromAperture(apertureM2, frequencyHz) {
  const gain = (4 * Math.PI * positive(apertureM2, 'apertureM2')) /
    wavelengthM(frequencyHz) ** 2;
  return 10 * Math.log10(gain);
}

/**
 * Symmetric 3 dB beamwidth estimate from gain, θ ≈ sqrt(41253 / G).
 *
 * The constant is the full-sphere solid angle in square degrees; the estimate
 * assumes a single symmetric main lobe and no losses.
 *
 * @param {number} gainDbi
 * @returns {number} degrees
 */
export function beamwidthEstimateDeg(gainDbi) {
  const gain = 10 ** (finite(gainDbi, 'gainDbi') / 10);
  return Math.sqrt(41253 / gain);
}

/**
 * Far-field field strength for an isotropic radiator:
 *   E(dBµV/m) = EIRP(dBm) + 104.77 - 20 log10(d_m).
 * @param {number} eirpDbmValue
 * @param {number} distanceM
 * @returns {number} dBµV/m
 */
export function isotropicFieldStrengthDbuvPerM(eirpDbmValue, distanceM) {
  return finite(eirpDbmValue, 'eirpDbm') + 104.7712 -
    20 * Math.log10(positive(distanceM, 'distanceM'));
}
