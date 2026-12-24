/**
 * Decibel, power and noise-factor arithmetic.
 *
 * Everything is defined in terms of the decibel identity
 *
 *   L_dB = 10 log10(P / P_ref)      (power quantities)
 *   L_dB = 20 log10(A / A_ref)      (amplitude quantities)
 *
 * and the thermal-noise identity P = k T B. The reference temperature is the
 * conventional 290 K, which is why the noise floor is -174 dBm/Hz and not
 * -173.98 dBm/Hz: the constant is exactly 10 log10(k * 290 K * 1 Hz * 1000).
 */

import { PhyFormatError, PhyRangeError } from '../errors.js';
import { finite, nonEmptyArray, positive } from './validate.js';

/** Boltzmann constant, J/K. */
export const BOLTZMANN_J_PER_K = 1.380649e-23;

/** Conventional noise reference temperature, K. */
export const REFERENCE_TEMPERATURE_K = 290;

/**
 * Power ratio to decibels.
 * @param {number} ratio
 * @returns {number}
 */
export function powerRatioToDb(ratio) {
  return 10 * Math.log10(positive(ratio, 'ratio'));
}

/**
 * Decibels to a power ratio.
 * @param {number} db
 * @returns {number}
 */
export function dbToPowerRatio(db) {
  return 10 ** (finite(db, 'db') / 10);
}

/**
 * Amplitude/voltage ratio to decibels.
 * @param {number} ratio
 * @returns {number}
 */
export function amplitudeRatioToDb(ratio) {
  return 20 * Math.log10(positive(ratio, 'ratio'));
}

/**
 * Decibels to an amplitude ratio.
 * @param {number} db
 * @returns {number}
 */
export function dbToAmplitudeRatio(db) {
  return 10 ** (finite(db, 'db') / 20);
}

/**
 * Watts to dBm.
 * @param {number} watts
 * @returns {number}
 */
export function wattsToDbm(watts) {
  return 10 * Math.log10(positive(watts, 'watts') * 1000);
}

/**
 * dBm to watts.
 * @param {number} dbm
 * @returns {number}
 */
export function dbmToWatts(dbm) {
  return 10 ** (finite(dbm, 'dbm') / 10) / 1000;
}

/**
 * dBm to milliwatts.
 * @param {number} dbm
 * @returns {number}
 */
export function dbmToMilliwatts(dbm) {
  return 10 ** (finite(dbm, 'dbm') / 10);
}

/**
 * Milliwatts to dBm.
 * @param {number} milliwatts
 * @returns {number}
 */
export function milliwattsToDbm(milliwatts) {
  return 10 * Math.log10(positive(milliwatts, 'milliwatts'));
}

/**
 * dBm to dBW.
 * @param {number} dbm
 * @returns {number}
 */
export function dbmToDbw(dbm) {
  return finite(dbm, 'dbm') - 30;
}

/**
 * dBW to dBm.
 * @param {number} dbw
 * @returns {number}
 */
export function dbwToDbm(dbw) {
  return finite(dbw, 'dbw') + 30;
}

/**
 * Sum independent power levels expressed in dB.
 *
 * 10 log10(10^(a/10) + 10^(b/10) + ...). Adding two equal levels returns
 * `a + 3.0103`, which is the familiar 3 dB power doubling.
 *
 * @param {...number} levels
 * @returns {number}
 */
export function sumDb(...levels) {
  if (levels.length === 0) {
    throw new PhyFormatError('sumDb needs at least one level');
  }
  let total = 0;
  for (const level of levels) total += dbToPowerRatio(level);
  return powerRatioToDb(total);
}

/**
 * Difference of two power levels in dB, rejecting a negative result.
 * @param {number} a
 * @param {number} b
 * @returns {number}
 */
export function subtractDb(a, b) {
  const ratio = dbToPowerRatio(a) - dbToPowerRatio(b);
  if (ratio <= 0) {
    throw new PhyRangeError('subtractDb result is not a positive power ratio', {
      field: 'levels',
      value: [a, b],
    });
  }
  return powerRatioToDb(ratio);
}

/**
 * Noise factor from a noise figure in dB.
 * @param {number} noiseFigureDb
 * @returns {number}
 */
export function noiseFigureToFactor(noiseFigureDb) {
  return dbToPowerRatio(noiseFigureDb);
}

/**
 * Noise figure in dB from a noise factor.
 * @param {number} factor
 * @returns {number}
 */
export function factorToNoiseFigureDb(factor) {
  return powerRatioToDb(factor);
}

/**
 * Equivalent noise temperature for a noise figure.
 * T_e = T_0 (F - 1), with T_0 = 290 K.
 * @param {number} noiseFigureDb
 * @returns {number}
 */
export function noiseTemperatureFromNoiseFigure(noiseFigureDb) {
  return REFERENCE_TEMPERATURE_K * (noiseFigureToFactor(noiseFigureDb) - 1);
}

/**
 * Noise figure for an equivalent noise temperature.
 * @param {number} temperatureK
 * @returns {number}
 */
export function noiseFigureFromNoiseTemperature(temperatureK) {
  return factorToNoiseFigureDb(1 + positive(temperatureK, 'temperatureK') / REFERENCE_TEMPERATURE_K);
}

/**
 * Cascade gain of stages in series: the gains simply add in dB.
 * @param {{gainDb: number}[]} stages
 * @returns {number}
 */
export function cascadeGainDb(stages) {
  nonEmptyArray(stages, 'stages');
  let gain = 0;
  for (const stage of stages) gain += finite(stage.gainDb, 'stage gainDb');
  return gain;
}

/**
 * Friis cascade noise figure.
 *
 *   F = F_1 + (F_2 - 1)/G_1 + (F_3 - 1)/(G_1 G_2) + ...
 *
 * The first stage dominates, which is why an LNA sits at the antenna.
 *
 * @param {{noiseFigureDb: number, gainDb: number}[]} stages
 * @returns {number} cascaded noise figure in dB
 */
export function cascadeNoiseFigureDb(stages) {
  nonEmptyArray(stages, 'stages');
  let factor = 0;
  let cumulativeGain = 1;
  for (const [index, stage] of stages.entries()) {
    const f = noiseFigureToFactor(finite(stage.noiseFigureDb, 'stage noiseFigureDb'));
    if (index === 0) factor = f;
    else factor += (f - 1) / cumulativeGain;
    cumulativeGain *= dbToPowerRatio(finite(stage.gainDb, 'stage gainDb'));
  }
  return factorToNoiseFigureDb(factor);
}

/**
 * Thermal noise power in watts: P = k T B.
 * @param {number} bandwidthHz
 * @param {number} [temperatureK]
 * @returns {number}
 */
export function thermalNoiseWatts(bandwidthHz, temperatureK = REFERENCE_TEMPERATURE_K) {
  return BOLTZMANN_J_PER_K * positive(temperatureK, 'temperatureK') *
    positive(bandwidthHz, 'bandwidthHz');
}

/**
 * Thermal noise power in dBm: 10 log10(k T B * 1000).
 * @param {number} bandwidthHz
 * @param {number} [temperatureK]
 * @returns {number}
 */
export function thermalNoiseDbm(bandwidthHz, temperatureK = REFERENCE_TEMPERATURE_K) {
  return wattsToDbm(thermalNoiseWatts(bandwidthHz, temperatureK));
}
