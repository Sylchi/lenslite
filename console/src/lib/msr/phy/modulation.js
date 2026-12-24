/**
 * Digital modulation: constellations, Gray mapping, EVM and AWGN error rates.
 *
 * Every constellation is normalised to unit average symbol energy, so Es/N0
 * values are directly comparable across schemes. Square QAM uses independent
 * Gray coding on the I and Q rails; PSK uses a Gray-coded phase index.
 *
 * The BER expressions are the standard union-bound/nearest-neighbour
 * approximations for Gray-coded symbols on an AWGN channel. They are accurate
 * to a fraction of a dB at useful error rates and are not a substitute for a
 * link-level simulation with real impairment models.
 */

import { PhyFormatError, PhyRangeError } from '../errors.js';
import { finite, nonEmptyArray, positive } from './validate.js';

/** @typedef {{i: number, q: number}} Symbol */

/**
 * Supported schemes. `order` is M in M-ary, `bitsPerSymbol` is log2(M).
 */
export const MODULATION_SCHEMES = Object.freeze([
  Object.freeze({ id: 'bpsk', name: 'BPSK', family: 'psk', order: 2, bitsPerSymbol: 1 }),
  Object.freeze({ id: 'qpsk', name: 'QPSK', family: 'psk', order: 4, bitsPerSymbol: 2 }),
  Object.freeze({ id: '8psk', name: '8-PSK', family: 'psk', order: 8, bitsPerSymbol: 3 }),
  Object.freeze({ id: '16qam', name: '16-QAM', family: 'qam', order: 16, bitsPerSymbol: 4 }),
  Object.freeze({ id: '64qam', name: '64-QAM', family: 'qam', order: 64, bitsPerSymbol: 6 }),
  Object.freeze({ id: '256qam', name: '256-QAM', family: 'qam', order: 256, bitsPerSymbol: 8 }),
  Object.freeze({ id: '1024qam', name: '1024-QAM', family: 'qam', order: 1024, bitsPerSymbol: 10 }),
]);

const SCHEMES_BY_ID = new Map(MODULATION_SCHEMES.map((entry) => [entry.id, entry]));
const CONSTELLATIONS = new Map();

/**
 * Look up a modulation scheme.
 * @param {string} scheme
 * @returns {{id: string, name: string, family: string, order: number, bitsPerSymbol: number}}
 */
export function schemeInfo(scheme) {
  const entry = SCHEMES_BY_ID.get(scheme);
  if (!entry) {
    throw new PhyFormatError('unknown modulation scheme', { field: 'scheme', value: scheme });
  }
  return entry;
}

/**
 * Bits carried by one symbol.
 * @param {string} scheme
 * @returns {number}
 */
export function bitsPerSymbol(scheme) {
  return schemeInfo(scheme).bitsPerSymbol;
}

/**
 * Gray code for an index: g = k XOR (k >> 1).
 * @param {number} index
 * @param {number} bits
 * @returns {string}
 */
function grayCode(index, bits) {
  return (index ^ (index >> 1)).toString(2).padStart(bits, '0');
}

/**
 * Inverse Gray mapping: XOR-fold the code back to its index.
 * @param {number} code
 * @returns {number}
 */
function inverseGray(code) {
  let index = 0;
  for (let value = code; value > 0; value >>= 1) index ^= value;
  return index;
}

/** @param {number} value */
function clean(value) {
  return Math.abs(value) < 1e-15 ? 0 : value;
}

/**
 * Build a constellation in symbol order. Each entry carries its bit label,
 * I/Q coordinates, magnitude and phase.
 * @param {{id: string, family: string, order: number, bitsPerSymbol: number}} info
 * @returns {ReadonlyArray<{symbol: number, bits: string, i: number, q: number,
 *   magnitude: number, phaseDeg: number}>}
 */
function buildConstellation(info) {
  const entries = [];
  if (info.family === 'psk') {
    const offset = info.order === 4 ? Math.PI / 4 : 0;
    for (let index = 0; index < info.order; index += 1) {
      const phase = (2 * Math.PI * index) / info.order + offset;
      const i = clean(Math.cos(phase));
      const q = clean(Math.sin(phase));
      entries.push(Object.freeze({
        symbol: index,
        bits: grayCode(index, info.bitsPerSymbol),
        i,
        q,
        magnitude: 1,
        phaseDeg: (phase * 180) / Math.PI,
      }));
    }
    return Object.freeze(entries);
  }

  const side = Math.round(Math.sqrt(info.order));
  const halfBits = info.bitsPerSymbol / 2;
  const scale = Math.sqrt(3 / (2 * (info.order - 1)));
  let symbol = 0;
  for (let row = 0; row < side; row += 1) {
    const levelQ = 2 * row - (side - 1);
    for (let column = 0; column < side; column += 1) {
      const levelI = 2 * column - (side - 1);
      const i = clean(levelI * scale);
      const q = clean(levelQ * scale);
      entries.push(Object.freeze({
        symbol,
        bits: grayCode(column, halfBits) + grayCode(row, halfBits),
        i,
        q,
        magnitude: Math.hypot(i, q),
        phaseDeg: (Math.atan2(q, i) * 180) / Math.PI,
      }));
      symbol += 1;
    }
  }
  return Object.freeze(entries);
}

/**
 * Constellation points normalised to unit average symbol energy.
 * @param {string} scheme
 * @returns {ReadonlyArray<{symbol: number, bits: string, i: number, q: number,
 *   magnitude: number, phaseDeg: number}>}
 */
export function constellation(scheme) {
  const info = schemeInfo(scheme);
  let entries = CONSTELLATIONS.get(info.id);
  if (!entries) {
    entries = buildConstellation(info);
    CONSTELLATIONS.set(info.id, entries);
  }
  return entries;
}

/**
 * Normalise a bit string or bit array.
 * @param {string|number[]} bits
 * @returns {number[]}
 */
function toBitArray(bits) {
  if (typeof bits === 'string') {
    if (!/^[01]+$/.test(bits)) {
      throw new PhyFormatError('bits must contain only 0 and 1', { field: 'bits', value: bits });
    }
    return Array.from(bits, (character) => Number(character));
  }
  if (!Array.isArray(bits)) {
    throw new PhyFormatError('bits must be a string or an array', { field: 'bits', value: bits });
  }
  return bits.map((bit, index) => {
    if (bit !== 0 && bit !== 1) {
      throw new PhyFormatError('bit must be 0 or 1', { field: `bits[${index}]`, value: bit });
    }
    return bit;
  });
}

/**
 * Map bits to constellation points. The bit count must be a multiple of the
 * scheme's bits per symbol.
 * @param {string} scheme
 * @param {string|number[]} bits
 * @returns {Symbol[]}
 */
export function modulateBits(scheme, bits) {
  const info = schemeInfo(scheme);
  const stream = toBitArray(bits);
  if (stream.length % info.bitsPerSymbol !== 0) {
    throw new PhyFormatError(
      `bit count must be a multiple of ${info.bitsPerSymbol} for ${info.id}`,
      { field: 'bits', value: stream.length },
    );
  }
  const points = constellation(info.id);
  const symbols = [];
  for (let offset = 0; offset < stream.length; offset += info.bitsPerSymbol) {
    const label = stream.slice(offset, offset + info.bitsPerSymbol);
    const half = info.bitsPerSymbol / 2;
    const index = info.family === 'psk'
      ? inverseGray(Number.parseInt(label.join(''), 2))
      : inverseGray(Number.parseInt(label.slice(half).join(''), 2)) *
        Math.round(Math.sqrt(info.order)) +
        inverseGray(Number.parseInt(label.slice(0, half).join(''), 2));
    symbols.push(points[index]);
  }
  return symbols;
}

/**
 * Hard-decision demapping: pick the nearest constellation point.
 * @param {string} scheme
 * @param {ReadonlyArray<Symbol|{re: number, im: number}>} symbols
 * @returns {string} bit string
 */
export function demodulateSymbols(scheme, symbols) {
  const info = schemeInfo(scheme);
  nonEmptyArray(symbols, 'symbols');
  const points = constellation(info.id);
  let bits = '';
  for (const [index, symbol] of symbols.entries()) {
    const i = finite(symbol.i ?? symbol.re, `symbols[${index}].i`);
    const q = finite(symbol.q ?? symbol.im, `symbols[${index}].q`);
    let best = points[0];
    let bestDistance = Infinity;
    for (const point of points) {
      const distance = (i - point.i) ** 2 + (q - point.q) ** 2;
      if (distance < bestDistance) {
        best = point;
        bestDistance = distance;
      }
    }
    bits += best.bits;
  }
  return bits;
}

/**
 * Symbol rate for a bit rate.
 * @param {number} bitRateBps
 * @param {string} scheme
 * @returns {number} symbols/s
 */
export function symbolRateHz(bitRateBps, scheme) {
  return positive(bitRateBps, 'bitRateBps') / bitsPerSymbol(scheme);
}

/**
 * Bit rate for a symbol rate.
 * @param {number} symbolRate
 * @param {string} scheme
 * @returns {number} bits/s
 */
export function bitRateBps(symbolRate, scheme) {
  return positive(symbolRate, 'symbolRateHz') * bitsPerSymbol(scheme);
}

/**
 * Occupied bandwidth of a linearly modulated signal:
 *   B = R_s (1 + α),
 * where α is the root-raised-cosine excess bandwidth (roll-off).
 * @param {number} symbolRate
 * @param {number} rolloff
 * @returns {number} Hz
 */
export function occupiedBandwidthHz(symbolRate, rolloff) {
  const alpha = finite(rolloff, 'rolloff');
  if (alpha < 0 || alpha > 1) {
    throw new PhyRangeError('rolloff must be between 0 and 1', { field: 'rolloff', value: alpha });
  }
  return positive(symbolRate, 'symbolRateHz') * (1 + alpha);
}

/**
 * Carson's rule for an FM signal: B ≈ 2(Δf + f_m).
 * @param {number} deviationHz
 * @param {number} modulatingHz
 * @returns {number} Hz
 */
export function carsonBandwidthHz(deviationHz, modulatingHz) {
  return 2 * (positive(deviationHz, 'deviationHz') + positive(modulatingHz, 'modulatingHz'));
}

/**
 * Complementary error function, Abramowitz-Stegun 7.1.26.
 * Absolute error below 1.5e-7, which is far below the uncertainty of the
 * error-rate approximations that use it.
 * @param {number} x
 * @returns {number}
 */
export function erfc(x) {
  const value = finite(x, 'x');
  const sign = value < 0 ? -1 : 1;
  const z = Math.abs(value);
  const t = 1 / (1 + 0.3275911 * z);
  const polynomial = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t -
    0.284496736) * t + 0.254829592) * t;
  return 1 - sign * (1 - polynomial * Math.exp(-z * z));
}

/**
 * Gaussian tail probability, Q(x) = 0.5 erfc(x / sqrt(2)).
 * @param {number} x
 * @returns {number}
 */
export function qFunction(x) {
  return 0.5 * erfc(finite(x, 'x') / Math.SQRT2);
}

/**
 * Es/N0 for a given Eb/N0: Es/N0 = Eb/N0 + 10 log10(bits per symbol).
 * @param {number} ebn0Db
 * @param {string} scheme
 * @returns {number} dB
 */
export function esN0FromEbN0(ebn0Db, scheme) {
  return finite(ebn0Db, 'ebn0Db') + 10 * Math.log10(bitsPerSymbol(scheme));
}

/**
 * Eb/N0 for a given Es/N0.
 * @param {number} esn0Db
 * @param {string} scheme
 * @returns {number} dB
 */
export function ebN0FromEsN0(esn0Db, scheme) {
  return finite(esn0Db, 'esn0Db') - 10 * Math.log10(bitsPerSymbol(scheme));
}

/**
 * Bit error rate on an AWGN channel for Gray-coded symbols.
 *
 * BPSK/QPSK:  Q(sqrt(2 Eb/N0))
 * 8-PSK:      (2/3) Q(sqrt(6 Eb/N0) sin(pi/8))
 * M-QAM:      (4/b)(1 - 1/sqrt(M)) Q(sqrt(3b Eb/N0 / (M - 1)))
 *
 * @param {string} scheme
 * @param {number} ebn0Db
 * @returns {number}
 */
export function berAwgn(scheme, ebn0Db) {
  const info = schemeInfo(scheme);
  const gamma = 10 ** (finite(ebn0Db, 'ebn0Db') / 10);
  if (info.id === 'bpsk' || info.id === 'qpsk') {
    return qFunction(Math.sqrt(2 * gamma));
  }
  if (info.id === '8psk') {
    return (2 / 3) * qFunction(Math.sqrt(2 * 3 * gamma) * Math.sin(Math.PI / 8));
  }
  const m = info.order;
  const b = info.bitsPerSymbol;
  return (4 / b) * (1 - 1 / Math.sqrt(m)) *
    qFunction(Math.sqrt((3 * b * gamma) / (m - 1)));
}

/**
 * Symbol error rate on an AWGN channel.
 *
 * @param {string} scheme
 * @param {number} esn0Db
 * @returns {number}
 */
export function serAwgn(scheme, esn0Db) {
  const info = schemeInfo(scheme);
  const gamma = 10 ** (finite(esn0Db, 'esn0Db') / 10);
  if (info.id === 'bpsk') return qFunction(Math.sqrt(2 * gamma));
  if (info.id === 'qpsk') {
    const q = qFunction(Math.sqrt(gamma));
    return 2 * q - q * q;
  }
  if (info.id === '8psk') {
    return 2 * qFunction(Math.sqrt(2 * gamma) * Math.sin(Math.PI / 8));
  }
  const m = info.order;
  const q = qFunction(Math.sqrt((3 * gamma) / (m - 1)));
  return 4 * (1 - 1 / Math.sqrt(m)) * q - 4 * (1 - 1 / Math.sqrt(m)) ** 2 * q * q;
}

/**
 * RMS error-vector magnitude relative to the reference constellation.
 * @param {ReadonlyArray<Symbol>} measured
 * @param {ReadonlyArray<Symbol>} reference
 * @returns {number} linear ratio
 */
export function evmRms(measured, reference) {
  nonEmptyArray(measured, 'measured');
  nonEmptyArray(reference, 'reference');
  if (measured.length !== reference.length) {
    throw new PhyFormatError('measured and reference must have the same length', {
      field: 'length',
      value: [measured.length, reference.length],
    });
  }
  let errorPower = 0;
  let referencePower = 0;
  for (let index = 0; index < measured.length; index += 1) {
    const mi = finite(measured[index].i ?? measured[index].re, `measured[${index}].i`);
    const mq = finite(measured[index].q ?? measured[index].im, `measured[${index}].q`);
    const ri = finite(reference[index].i ?? reference[index].re, `reference[${index}].i`);
    const rq = finite(reference[index].q ?? reference[index].im, `reference[${index}].q`);
    errorPower += (mi - ri) ** 2 + (mq - rq) ** 2;
    referencePower += ri ** 2 + rq ** 2;
  }
  if (referencePower === 0) {
    throw new PhyRangeError('reference constellation has zero power', { field: 'reference' });
  }
  return Math.sqrt(errorPower / referencePower);
}

/**
 * EVM as a percentage.
 * @param {number} rms
 * @returns {number}
 */
export function evmPercentFromRms(rms) {
  return positive(rms, 'rms') * 100;
}

/**
 * EVM in dB.
 * @param {number} rms
 * @returns {number} dB
 */
export function evmDbFromRms(rms) {
  return 20 * Math.log10(positive(rms, 'rms'));
}

/**
 * EVM percentage to dB.
 * @param {number} percent
 * @returns {number} dB
 */
export function evmDbFromPercent(percent) {
  return 20 * Math.log10(positive(percent, 'percent') / 100);
}

/**
 * SNR implied by an EVM percentage: SNR = -20 log10(EVM).
 * @param {number} percent
 * @returns {number} dB
 */
export function snrDbFromEvmPercent(percent) {
  return -evmDbFromPercent(percent);
}

/**
 * EVM percentage implied by an SNR.
 * @param {number} snrDbValue
 * @returns {number} percent
 */
export function evmPercentFromSnrDb(snrDbValue) {
  return 100 * 10 ** (-finite(snrDbValue, 'snrDb') / 20);
}
