/**
 * Channel coding: CRC, Hamming, convolutional codes with Viterbi decoding,
 * the LTE Gold sequence and simple interleavers.
 *
 * These are textbook constructions with published parameters, not a
 * reimplementation of the full 3GPP transport-channel chain. The point is to
 * make the underlying algebra executable and testable: a CRC is polynomial
 * division over GF(2), a convolutional code is a shift register over GF(2),
 * and the Gold sequence is two LFSRs XORed after a fixed offset.
 */

import { PhyFormatError, PhyRangeError } from '../errors.js';
import { integer, integerInRange, nonEmptyArray, positive } from './validate.js';

/**
 * Normalise bytes to an array of integers 0..255.
 * @param {ArrayLike<number>} data
 * @param {string} [field]
 * @returns {number[]}
 */
export function toBytes(data, field = 'data') {
  if (data === null || typeof data !== 'object' || typeof data.length !== 'number') {
    throw new PhyFormatError(`${field} must be an array of bytes`, { field, value: data });
  }
  const bytes = new Array(data.length);
  for (let index = 0; index < data.length; index += 1) {
    const value = data[index];
    if (!Number.isInteger(value) || value < 0 || value > 255) {
      throw new PhyFormatError(`${field}[${index}] must be a byte`, {
        field: `${field}[${index}]`,
        value,
      });
    }
    bytes[index] = value;
  }
  return bytes;
}

/**
 * Non-reflected (MSB-first) CRC over a byte array.
 * @param {ArrayLike<number>} data
 * @param {{width: number, polynomial: number, init?: number, xorout?: number}} config
 * @returns {number}
 */
export function crcMsbFirst(data, config) {
  const bytes = toBytes(data);
  const width = integerInRange(config.width, 8, 32, 'width');
  const polynomial = integer(config.polynomial, 'polynomial');
  const modulus = 2 ** width;
  const topBit = 2 ** (width - 1);
  const reduce = (value) => ((value >>> 0) % modulus);
  let crc = reduce(config.init ?? 0);
  for (const byte of bytes) {
    crc = reduce(crc ^ (byte * 2 ** (width - 8)));
    for (let bit = 0; bit < 8; bit += 1) {
      const shifted = (crc * 2) % modulus;
      crc = (crc & topBit) !== 0 ? reduce(shifted ^ polynomial) : shifted;
    }
  }
  return reduce(crc ^ (config.xorout ?? 0));
}

/**
 * Reflected (LSB-first) CRC over a byte array.
 * @param {ArrayLike<number>} data
 * @param {{width: number, polynomial: number, init?: number, xorout?: number}} config
 * @returns {number}
 */
export function crcLsbFirst(data, config) {
  const bytes = toBytes(data);
  const width = integerInRange(config.width, 8, 32, 'width');
  const polynomial = integer(config.polynomial, 'polynomial');
  const modulus = 2 ** width;
  const reduce = (value) => ((value >>> 0) % modulus);
  let crc = reduce(config.init ?? 0);
  for (const byte of bytes) {
    crc = reduce(crc ^ byte);
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? reduce((crc >>> 1) ^ polynomial) : crc >>> 1;
    }
  }
  return reduce(crc ^ (config.xorout ?? 0));
}

/** CRC-16/ARC: poly 0x8005 reflected, init 0, xorout 0. */
export function crc16Arc(data) {
  return crcLsbFirst(data, { width: 16, polynomial: 0xA001 });
}

/** LTE CRC-24A: poly 0x864CFB, init 0, MSB-first. */
export function crc24A(data) {
  return crcMsbFirst(data, { width: 24, polynomial: 0x864CFB });
}

/** LTE CRC-24B: poly 0x800063, init 0, MSB-first. */
export function crc24B(data) {
  return crcMsbFirst(data, { width: 24, polynomial: 0x800063 });
}

/** CRC-32/ISO-HDLC: reflected poly 0xEDB88320, init/xorout all ones. */
export function crc32(data) {
  return crcLsbFirst(data, {
    width: 32,
    polynomial: 0xEDB88320,
    init: 0xFFFFFFFF,
    xorout: 0xFFFFFFFF,
  });
}

/**
 * Return the CRC as big-endian bytes.
 * @param {number} crc
 * @param {number} width
 * @returns {number[]}
 */
export function crcBytes(crc, width) {
  const size = integerInRange(width, 8, 32, 'width') / 8;
  if (!Number.isInteger(size)) {
    throw new PhyFormatError('width must be a multiple of 8', { field: 'width', value: width });
  }
  const mask = 2 ** width - 1;
  return Array.from({ length: size }, (_, index) => {
    const shift = (size - 1 - index) * 8;
    return Math.floor(((crc & mask) >>> 0) / 2 ** shift) & 0xFF;
  });
}

/**
 * Encode a 4-bit nibble as Hamming(7,4).
 * Positions 1,2,4 are parity; 3,5,6,7 carry d1..d4.
 * @param {number} nibble 0..15
 * @returns {number[]} seven bits
 */
export function hammingEncode74(nibble) {
  const data = integerInRange(nibble, 0, 15, 'nibble');
  const d1 = (data >> 3) & 1;
  const d2 = (data >> 2) & 1;
  const d3 = (data >> 1) & 1;
  const d4 = data & 1;
  return [
    d1 ^ d2 ^ d4,
    d1 ^ d3 ^ d4,
    d1,
    d2 ^ d3 ^ d4,
    d2,
    d3,
    d4,
  ];
}

/**
 * Decode Hamming(7,4), correcting a single-bit error.
 *
 * Hamming(7,4) cannot distinguish a double-bit error from a single-bit error
 * in a different position; `errors` reports whether a correction was applied,
 * and callers that need double-error detection should add an overall parity
 * bit (SEC-DED).
 *
 * @param {ArrayLike<number>} codeword seven bits
 * @returns {{data: number, bits: number[], errors: number, corrected: boolean}}
 */
export function hammingDecode74(codeword) {
  const bits = bitArrayFrom(codeword, 7, 'codeword');
  const [p1, p2, d1, p4, d2, d3, d4] = bits;
  const s1 = p1 ^ d1 ^ d2 ^ d4;
  const s2 = p2 ^ d1 ^ d3 ^ d4;
  const s4 = p4 ^ d2 ^ d3 ^ d4;
  const syndrome = s1 + 2 * s2 + 4 * s4;
  const correctedBits = bits.slice();
  if (syndrome > 0) correctedBits[syndrome - 1] ^= 1;
  const data = (correctedBits[2] << 3) | (correctedBits[4] << 2) |
    (correctedBits[5] << 1) | correctedBits[6];
  return {
    data,
    bits: correctedBits,
    errors: syndrome === 0 ? 0 : 1,
    corrected: syndrome !== 0,
  };
}

/**
 * Normalise a fixed-length bit sequence.
 * @param {string|ArrayLike<number>} bits
 * @param {number} [length]
 * @param {string} [field]
 * @returns {number[]}
 */
function bitArrayFrom(bits, length, field = 'bits') {
  let values;
  if (typeof bits === 'string') {
    if (!/^[01]*$/.test(bits)) {
      throw new PhyFormatError(`${field} must contain only 0 and 1`, { field, value: bits });
    }
    values = Array.from(bits, (character) => Number(character));
  } else {
    if (bits === null || typeof bits !== 'object' || typeof bits.length !== 'number') {
      throw new PhyFormatError(`${field} must be a bit string or array`, { field, value: bits });
    }
    values = Array.from(bits);
  }
  for (const [index, bit] of values.entries()) {
    if (bit !== 0 && bit !== 1) {
      throw new PhyFormatError(`${field}[${index}] must be 0 or 1`, {
        field: `${field}[${index}]`,
        value: bit,
      });
    }
  }
  if (length !== undefined && values.length !== length) {
    throw new PhyFormatError(`${field} must have ${length} bits`, {
      field,
      value: values.length,
    });
  }
  return values;
}

/**
 * Parity of the set bits of an integer.
 * @param {number} value
 * @returns {number} 0 or 1
 */
function parity(value) {
  let bits = value;
  let result = 0;
  while (bits !== 0) {
    result ^= bits & 1;
    bits >>>= 1;
  }
  return result;
}

/** LTE rate-1/2 constraint-length-7 polynomials, octal. */
export const LTE_CONVOLUTIONAL_POLYNOMIALS = Object.freeze([0o133, 0o171, 0o165]);

/**
 * Convolutional encoder over GF(2).
 *
 * Each output bit is the parity of the input bit and the previous K-1 bits
 * masked by one polynomial. With `terminate`, K-1 zero bits flush the register
 * so the final state is zero and the decoder can force the trellis end.
 *
 * @param {string|number[]} bits
 * @param {{polynomials?: number[], constraintLength?: number, terminate?: boolean}} [options]
 * @returns {number[]}
 */
export function convolutionalEncode(bits, options = {}) {
  const input = Array.from(bitArrayFrom(bits));
  const polynomials = options.polynomials ?? [...LTE_CONVOLUTIONAL_POLYNOMIALS];
  nonEmptyArray(polynomials, 'polynomials');
  const constraintLength = integerInRange(options.constraintLength ?? 7, 2, 12, 'constraintLength');
  const terminate = options.terminate ?? true;
  if (polynomials.some((poly) => !Number.isInteger(poly) || poly <= 0)) {
    throw new PhyFormatError('polynomials must be positive integers', {
      field: 'polynomials',
      value: polynomials,
    });
  }
  const states = 2 ** (constraintLength - 1);
  const output = [];
  let register = 0;
  const emit = (bit) => {
    const full = (register << 1) | bit;
    for (const polynomial of polynomials) output.push(parity(full & polynomial));
    register = full & (states - 1);
  };
  for (const bit of input) emit(bit);
  if (terminate) for (let index = 0; index < constraintLength - 1; index += 1) emit(0);
  return output;
}

/**
 * Hard-decision Viterbi decoder.
 *
 * The metric is Hamming distance, so the input is the raw encoded bit stream
 * (not soft values). With `terminated`, the traceback is forced to state zero
 * and the flushed tail bits are removed from the output.
 *
 * @param {string|number[]} encoded
 * @param {{polynomials?: number[], constraintLength?: number, terminated?: boolean}} [options]
 * @returns {number[]} decoded bits
 */
export function viterbiDecode(encoded, options = {}) {
  const received = Array.from(bitArrayFrom(encoded));
  const polynomials = options.polynomials ?? [...LTE_CONVOLUTIONAL_POLYNOMIALS];
  nonEmptyArray(polynomials, 'polynomials');
  const constraintLength = integerInRange(options.constraintLength ?? 7, 2, 12, 'constraintLength');
  const terminated = options.terminated ?? true;
  const outputs = polynomials.length;
  if (received.length % outputs !== 0) {
    throw new PhyFormatError('encoded length must be a multiple of the polynomial count', {
      field: 'encoded',
      value: received.length,
    });
  }
  const steps = received.length / outputs;
  if (terminated && steps < constraintLength - 1) {
    throw new PhyFormatError('encoded stream is shorter than the termination tail', {
      field: 'encoded',
      value: received.length,
    });
  }
  const states = 2 ** (constraintLength - 1);
  const mask = states - 1;
  let metrics = new Float64Array(states).fill(Infinity);
  metrics[0] = 0;
  const predecessors = [];
  const inputs = [];
  for (let step = 0; step < steps; step += 1) {
    const next = new Float64Array(states).fill(Infinity);
    const previous = new Int32Array(states).fill(-1);
    const chosen = new Uint8Array(states);
    const offset = step * outputs;
    for (let state = 0; state < states; state += 1) {
      if (!Number.isFinite(metrics[state])) continue;
      for (let bit = 0; bit <= 1; bit += 1) {
        const full = (state << 1) | bit;
        let cost = metrics[state];
        for (let index = 0; index < outputs; index += 1) {
          if (parity(full & polynomials[index]) !== received[offset + index]) cost += 1;
        }
        const nextState = full & mask;
        if (cost < next[nextState]) {
          next[nextState] = cost;
          previous[nextState] = state;
          chosen[nextState] = bit;
        }
      }
    }
    metrics = next;
    predecessors.push(previous);
    inputs.push(chosen);
  }
  let state = 0;
  if (!terminated) {
    let best = Infinity;
    for (let candidate = 0; candidate < states; candidate += 1) {
      if (metrics[candidate] < best) {
        best = metrics[candidate];
        state = candidate;
      }
    }
  } else if (!Number.isFinite(metrics[0])) {
    throw new PhyRangeError('no trellis path ends in state zero', { field: 'encoded' });
  }
  const decoded = new Array(steps);
  for (let step = steps - 1; step >= 0; step -= 1) {
    decoded[step] = inputs[step][state];
    state = predecessors[step][state];
  }
  return terminated ? decoded.slice(0, steps - (constraintLength - 1)) : decoded;
}

/**
 * LTE pseudo-random (Gold) sequence:
 *
 *   x1(n+31) = x1(n+3) XOR x1(n)
 *   x2(n+31) = x2(n+3) XOR x2(n+2) XOR x2(n+1) XOR x2(n)
 *   c(n) = x1(n + Nc) XOR x2(n + Nc),  Nc = 1600
 *
 * x1(0) = 1 and x2 is seeded with the 31 bits of `cinit`.
 *
 * @param {number} length
 * @param {number} [cinit]
 * @param {{nC?: number}} [options]
 * @returns {number[]}
 */
export function goldSequence(length, cinit = 0, options = {}) {
  const size = integer(length, 'length');
  if (size < 0) {
    throw new PhyRangeError('length must not be negative', { field: 'length', value: size });
  }
  const seed = integerInRange(cinit, 0, 0x7FFFFFFF, 'cinit');
  const nC = integer(options.nC ?? 1600, 'nC');
  if (nC < 0) {
    throw new PhyRangeError('nC must not be negative', { field: 'nC', value: nC });
  }
  const total = size + nC;
  if (total === 0) return [];
  const x1 = new Uint8Array(total + 31);
  const x2 = new Uint8Array(total + 31);
  x1[0] = 1;
  for (let index = 0; index < 31; index += 1) {
    x2[index] = (seed >>> index) & 1;
  }
  for (let index = 0; index < total; index += 1) {
    x1[index + 31] = x1[index + 3] ^ x1[index];
    x2[index + 31] = x2[index + 3] ^ x2[index + 2] ^ x2[index + 1] ^ x2[index];
  }
  const output = new Array(size);
  for (let index = 0; index < size; index += 1) {
    output[index] = x1[nC + index] ^ x2[nC + index];
  }
  return output;
}

/**
 * XOR a bit stream with the Gold sequence.
 * @param {string|number[]} bits
 * @param {{cinit?: number, offset?: number}} [options]
 * @returns {number[]}
 */
export function scrambleBits(bits, options = {}) {
  const input = Array.from(bitArrayFrom(bits));
  const offset = integer(options.offset ?? 0, 'offset');
  if (offset < 0) {
    throw new PhyRangeError('offset must not be negative', { field: 'offset', value: offset });
  }
  const sequence = goldSequence(offset + input.length, options.cinit ?? 0);
  return input.map((bit, index) => bit ^ sequence[offset + index]);
}

/**
 * Block interleaver: write rows, read columns.
 * @param {string|number[]} bits
 * @param {{rows: number, columns: number}} options
 * @returns {number[]}
 */
export function blockInterleave(bits, options) {
  const input = Array.from(bitArrayFrom(bits));
  const rows = positive(options.rows, 'rows');
  const columns = positive(options.columns, 'columns');
  if (!Number.isInteger(rows) || !Number.isInteger(columns)) {
    throw new PhyFormatError('rows and columns must be integers', {
      field: 'size',
      value: [rows, columns],
    });
  }
  if (input.length !== rows * columns) {
    throw new PhyFormatError('bit count must equal rows * columns', {
      field: 'bits',
      value: input.length,
    });
  }
  const output = new Array(input.length);
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      output[column * rows + row] = input[row * columns + column];
    }
  }
  return output;
}

/**
 * Inverse of `blockInterleave`.
 * @param {string|number[]} bits
 * @param {{rows: number, columns: number}} options
 * @returns {number[]}
 */
export function blockDeinterleave(bits, options) {
  const input = Array.from(bitArrayFrom(bits));
  const rows = positive(options.rows, 'rows');
  const columns = positive(options.columns, 'columns');
  if (!Number.isInteger(rows) || !Number.isInteger(columns)) {
    throw new PhyFormatError('rows and columns must be integers', {
      field: 'size',
      value: [rows, columns],
    });
  }
  if (input.length !== rows * columns) {
    throw new PhyFormatError('bit count must equal rows * columns', {
      field: 'bits',
      value: input.length,
    });
  }
  const output = new Array(input.length);
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      output[row * columns + column] = input[column * rows + row];
    }
  }
  return output;
}

/**
 * Repeat a bit stream.
 * @param {string|number[]} bits
 * @param {number} times
 * @returns {number[]}
 */
export function repeatBits(bits, times) {
  const input = bitArrayFrom(bits);
  const count = integerInRange(times, 1, 1e6, 'times');
  const output = [];
  for (let index = 0; index < count; index += 1) output.push(...input);
  return output;
}

/**
 * Hamming weight of a bit sequence.
 * @param {string|number[]} bits
 * @returns {number}
 */
export function hammingWeight(bits) {
  return bitArrayFrom(bits).reduce((sum, bit) => sum + bit, 0);
}

/**
 * Hamming distance between two equal-length bit sequences.
 * @param {string|number[]} a
 * @param {string|number[]} b
 * @returns {number}
 */
export function hammingDistance(a, b) {
  const left = bitArrayFrom(a, undefined, 'a');
  const right = bitArrayFrom(b, undefined, 'b');
  if (left.length !== right.length) {
    throw new PhyFormatError('bit sequences must have the same length', {
      field: 'length',
      value: [left.length, right.length],
    });
  }
  let distance = 0;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) distance += 1;
  }
  return distance;
}

/**
 * Log-likelihood ratio for BPSK on an AWGN channel with unit-energy symbols
 * (bit 0 = +1, bit 1 = -1): L = 2 y / σ².
 * @param {number} sample
 * @param {number} noiseVariance
 * @returns {number}
 */
export function bpskLlr(sample, noiseVariance) {
  return (2 * sample) / positive(noiseVariance, 'noiseVariance');
}

/**
 * Hard decision for BPSK: non-negative samples decode to bit 0.
 * @param {ReadonlyArray<number>} samples
 * @returns {number[]}
 */
export function bpskHardDecision(samples) {
  nonEmptyArray(samples, 'samples');
  return samples.map((sample, index) => (sample >= 0 ? 0 : 1));
}
