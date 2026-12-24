/**
 * Signal-level math: RF, modulation, OFDM numerologies, DSP and coding.
 *
 * This is the layer `lib/radio/` deliberately does not cover. Radio owns
 * identities and channel plans; this domain owns the equations behind the
 * waveform: link budgets, noise, propagation models, constellations, error
 * rates, transforms, filters, CRC/FEC and scrambling.
 *
 * There is no RF circuit simulation, no analogue front end and no
 * time-stepped modem. Every function is a closed-form computation or a
 * deterministic transform over arrays.
 *
 * ```js
 * import { freeSpacePathLossDb, berAwgn, fft, crc24A } from './lib/phy/index.js';
 * ```
 */

export { PhyError, PhyFormatError, PhyRangeError, PhyUnsupportedError } from '../errors.js';
export * from './units.js';
export * from './rf.js';
export * from './modulation.js';
export * from './ofdm.js';
export * from './dsp.js';
export * from './coding.js';
