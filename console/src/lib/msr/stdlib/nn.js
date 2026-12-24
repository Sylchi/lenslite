/**
 * A small trainable neural-network engine for the portable standard library.
 *
 * The engine is manual-backprop, not autograd: every layer caches what its
 * backward pass needs and accumulates parameter gradients. Batches are plain
 * `number[][]` arrays; the public `predict` calls take one flat sample. Nothing
 * here is a tensor framework — it targets small networks (thousands to tens of
 * thousands of parameters) that fit comfortably in the one-second interactive
 * budget. There is no GPU path, no checkpoint file format and no external
 * runtime.
 *
 * Supported layer families: Dense, elementwise activation layers, Dropout,
 * BatchNorm, Conv2D (im2col), Max/Avg pooling, global average pooling, Flatten
 * and a many-to-one SimpleRNN (unrolled BPTT). Optimizers: SGD (momentum and
 * Nesterov), AdaGrad, RMSProp, Adam and AdamW, plus L2 gradient clipping and
 * step/cosine learning-rate schedules.
 *
 * Determinism: initialisation, dropout and batch shuffling take a integer
 * `seed` and use mulberry32, so identical seeds produce identical runs.
 * Serialization (`toArray`/`fromArray`) is a plain-object checkpoint suitable
 * for keeping weights in memory or a project file.
 */

import {
  PI, abs, ceil, cos, exp, floor, imul, log, max as mathMax, min as mathMin, round,
  sign, sin, sqrt, tanh as libmTanh,
} from './libm.js';

/** @param {number} seed @returns {() => number} */
function mulberry32(seed) {
  let state = (Number(seed) >>> 0) || 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = imul(t ^ (t >>> 15), t | 1);
    t ^= t + imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** @param {unknown} value @param {string} name @returns {number} */
function finite(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${name}: expected a finite number`);
  }
  return value;
}

/** @param {unknown} value @param {string} name @returns {number} */
function positiveInteger(value, name) {
  if (!Number.isInteger(value) || value <= 0) throw new RangeError(`${name}: expected a positive integer`);
  return value;
}

/** @param {unknown} batch @param {string} name @returns {number[][]} */
function asBatch(batch, name = 'input') {
  if (!Array.isArray(batch) || batch.length === 0) {
    throw new TypeError(`${name}: expected a non-empty batch`);
  }
  const width = batch[0] && batch[0].length;
  if (!width) throw new RangeError(`${name}: rows are empty`);
  for (let i = 0; i < batch.length; i++) {
    if (!batch[i] || batch[i].length !== width) throw new RangeError(`${name}: ragged rows`);
    for (let j = 0; j < width; j++) batch[i][j] = finite(batch[i][j], `${name}[${i}][${j}]`);
  }
  return batch;
}

/** @param {unknown} vectorInput @param {string} name @returns {number[]} */
function asVector(vectorInput, name) {
  if (!Array.isArray(vectorInput) || vectorInput.length === 0) {
    throw new TypeError(`${name}: expected a non-empty array`);
  }
  const out = new Array(vectorInput.length);
  for (let i = 0; i < vectorInput.length; i++) out[i] = finite(vectorInput[i], `${name}[${i}]`);
  return out;
}

/** @param {number} fanIn @param {number} fanOut @param {number} seed @returns {Float64Array} */
function normalInit(fanIn, fanOut, seed) {
  const random = mulberry32(seed);
  const out = new Float64Array(fanIn * fanOut);
  for (let i = 0; i < out.length; i += 2) {
    let u = random();
    if (u === 0) u = Number.EPSILON;
    const radius = sqrt(-2 * log(u));
    const angle = 2 * PI * random();
    out[i] = radius * cos(angle);
    if (i + 1 < out.length) out[i + 1] = radius * sin(angle);
  }
  return out;
}

/** Normalised initialiser used for Dense/Conv weights. */
function scaleInit(values, scale) {
  for (let i = 0; i < values.length; i++) values[i] *= scale;
  return values;
}

/** @param {number} fanIn @param {number} fanOut @param {number} [seed] @returns {Float64Array} */
export function heInitializer(fanIn, fanOut, seed = 1) {
  positiveInteger(fanIn, 'fanIn');
  positiveInteger(fanOut, 'fanOut');
  return scaleInit(normalInit(fanIn, fanOut, seed), sqrt(2 / fanIn));
}

/** @param {number} fanIn @param {number} fanOut @param {number} [seed] @returns {Float64Array} */
export function xavierInitializer(fanIn, fanOut, seed = 1) {
  positiveInteger(fanIn, 'fanIn');
  positiveInteger(fanOut, 'fanOut');
  return scaleInit(normalInit(fanIn, fanOut, seed), sqrt(2 / (fanIn + fanOut)));
}

/** @param {number} fanIn @param {number} fanOut @param {number} [seed] @returns {Float64Array} */
export function lecunInitializer(fanIn, fanOut, seed = 1) {
  positiveInteger(fanIn, 'fanIn');
  positiveInteger(fanOut, 'fanOut');
  return scaleInit(normalInit(fanIn, fanOut, seed), sqrt(1 / fanIn));
}

/* ---------------------------------------------------------------------------
 * Activation functions
 * ------------------------------------------------------------------------- */

/** @param {number} x @returns {number} */
export function relu(x) {
  return x > 0 ? x : 0;
}

/** @param {number} x @param {number} [slope] @returns {number} */
export function leakyRelu(x, slope = 0.01) {
  return x > 0 ? x : slope * x;
}

/** @param {number} x @returns {number} */
export function sigmoid(x) {
  if (x >= 0) return 1 / (1 + exp(-x));
  const e = exp(x);
  return e / (1 + e);
}

/** @param {number} x @returns {number} */
export function tanh(x) {
  return libmTanh(x);
}

/** @param {number} x @param {number} [alpha] @returns {number} */
export function elu(x, alpha = 1) {
  return x > 0 ? x : alpha * (exp(x) - 1);
}

/** @param {number} x @returns {number} */
export function gelu(x) {
  const c = sqrt(2 / PI);
  return 0.5 * x * (1 + tanh(c * (x + 0.044715 * x * x * x)));
}

/** @param {number} x @returns {number} */
export function linear(x) {
  return x;
}

/** Numerically stable softmax over a row. @param {number[]} values @returns {number[]} */
export function softmax(values) {
  const row = asVector(values, 'softmax');
  let max = -Infinity;
  for (const value of row) max = mathMax(max, value);
  const exps = row.map((value) => exp(value - max));
  let total = 0;
  for (const value of exps) total += value;
  return exps.map((value) => value / total);
}

/** @param {string} name @returns {(x: number) => number} */
function activationFunction(name) {
  switch (name) {
    case 'relu': return relu;
    case 'leakyRelu': return (x) => leakyRelu(x);
    case 'sigmoid': return sigmoid;
    case 'tanh': return tanh;
    case 'elu': return (x) => elu(x);
    case 'gelu': return gelu;
    case 'linear': return linear;
    default: throw new RangeError(`unknown activation: ${name}`);
  }
}

/** @param {string} name @param {number} z @param {number} out @returns {number} */
function activationDerivative(name, z, out) {
  switch (name) {
    case 'relu': return z > 0 ? 1 : 0;
    case 'leakyRelu': return z > 0 ? 1 : 0.01;
    case 'sigmoid': return out * (1 - out);
    case 'tanh': return 1 - out * out;
    case 'elu': return z > 0 ? 1 : out + 1;
    case 'gelu': {
      const c = sqrt(2 / PI);
      const inner = c * (z + 0.044715 * z * z * z);
      const t = tanh(inner);
      return 0.5 * (1 + t) + 0.5 * z * (1 - t * t) * c * (1 + 3 * 0.044715 * z * z);
    }
    case 'linear': return 1;
    default: throw new RangeError(`unknown activation: ${name}`);
  }
}

/** @param {string} name @param {number[][]} z @returns {number[][]} */
function applyActivation(name, z) {
  if (name === 'softmax') return z.map(softmax);
  const fn = activationFunction(name);
  return z.map((row) => row.map(fn));
}

/** @param {string} name @param {number[][]} z @param {number[][]} out @param {number[][]} grad @returns {number[][]} */
function activationBackward(name, z, out, grad) {
  if (name === 'softmax') {
    return out.map((row, i) => {
      let dot = 0;
      for (let j = 0; j < row.length; j++) dot += grad[i][j] * row[j];
      return row.map((value, j) => value * (grad[i][j] - dot));
    });
  }
  return z.map((row, i) => row.map((value, j) => grad[i][j] * activationDerivative(name, value, out[i][j])));
}

/* ---------------------------------------------------------------------------
 * Loss functions
 * ------------------------------------------------------------------------- */

/** @param {number[][]} predicted @param {number[][]} target @returns {{loss: number, gradient: number[][]}} */
function lossBatches(predicted, target) {
  const p = asBatch(predicted, 'predicted');
  const t = asBatch(target, 'target');
  if (p.length !== t.length || p[0].length !== t[0].length) {
    throw new RangeError('loss: predicted and target shapes differ');
  }
  return { p, t };
}

/** @param {number[][]} predicted @param {number[][]} target */
export function mse(predicted, target) {
  const { p, t } = lossBatches(predicted, target);
  let total = 0;
  let count = 0;
  for (let i = 0; i < p.length; i++) {
    for (let j = 0; j < p[i].length; j++) {
      total += (p[i][j] - t[i][j]) ** 2;
      count++;
    }
  }
  return {
    loss: total / count,
    gradient: p.map((row, i) => row.map((value, j) => (2 * (value - t[i][j])) / count)),
  };
}

/** @param {number[][]} predicted @param {number[][]} target */
export function mae(predicted, target) {
  const { p, t } = lossBatches(predicted, target);
  let total = 0;
  let count = 0;
  for (let i = 0; i < p.length; i++) {
    for (let j = 0; j < p[i].length; j++) {
      total += abs(p[i][j] - t[i][j]);
      count++;
    }
  }
  return {
    loss: total / count,
    gradient: p.map((row, i) => row.map((value, j) => sign(value - t[i][j]) / count)),
  };
}

/** @param {number[][]} predicted @param {number[][]} target */
export function binaryCrossEntropy(predicted, target) {
  const { p, t } = lossBatches(predicted, target);
  let total = 0;
  let count = 0;
  for (let i = 0; i < p.length; i++) {
    for (let j = 0; j < p[i].length; j++) {
      const value = mathMin(1 - 1e-12, mathMax(1e-12, p[i][j]));
      total -= t[i][j] * log(value) + (1 - t[i][j]) * log(1 - value);
      count++;
    }
  }
  return {
    loss: total / count,
    gradient: p.map((row, i) => row.map((value, j) => {
      const clamped = mathMin(1 - 1e-12, mathMax(1e-12, value));
      return (clamped - t[i][j]) / (clamped * (1 - clamped) * count);
    })),
  };
}

/** @param {number[][]} predicted @param {number[][]} target */
export function categoricalCrossEntropy(predicted, target) {
  const { p, t } = lossBatches(predicted, target);
  let total = 0;
  for (let i = 0; i < p.length; i++) {
    for (let j = 0; j < p[i].length; j++) {
      if (t[i][j] !== 0) total -= t[i][j] * log(mathMax(1e-12, p[i][j]));
    }
  }
  return {
    loss: total / p.length,
    gradient: p.map((row, i) => row.map((value, j) => (
      t[i][j] === 0 ? 0 : (-t[i][j] / mathMax(1e-12, value)) / p.length
    ))),
  };
}

/** Fused softmax + cross entropy; takes logits. */
export function softmaxCrossEntropy(logits, target) {
  const z = asBatch(logits, 'logits');
  const t = asBatch(target, 'target');
  if (z.length !== t.length || z[0].length !== t[0].length) {
    throw new RangeError('softmaxCrossEntropy: shapes differ');
  }
  let total = 0;
  const gradient = z.map((row, i) => {
    let max = -Infinity;
    for (const value of row) max = mathMax(max, value);
    const exps = row.map((value) => exp(value - max));
    let sum = 0;
    for (const value of exps) sum += value;
    let logSum = log(sum) + max;
    for (let j = 0; j < row.length; j++) {
      if (t[i][j] !== 0) total -= t[i][j] * (row[j] - logSum);
    }
    return exps.map((value, j) => (value / sum - t[i][j]) / z.length);
  });
  return { loss: total / z.length, gradient };
}

/** @param {number[][]} predicted @param {number[][]} target @param {number} [delta] */
export function huber(predicted, target, delta = 1) {
  if (!(delta > 0)) throw new RangeError('huber: delta must be positive');
  const { p, t } = lossBatches(predicted, target);
  let total = 0;
  let count = 0;
  const gradient = p.map((row, i) => row.map((value, j) => {
    const error = value - t[i][j];
    count++;
    if (abs(error) <= delta) {
      total += 0.5 * error * error;
      return error;
    }
    total += delta * (abs(error) - 0.5 * delta);
    return delta * sign(error);
  }));
  return {
    loss: total / count,
    gradient: gradient.map((row) => row.map((value) => value / count)),
  };
}

/** Hinge loss with ±1 targets. */
export function hinge(predicted, target) {
  const { p, t } = lossBatches(predicted, target);
  let total = 0;
  let count = 0;
  const gradient = p.map((row, i) => row.map((value, j) => {
    const margin = 1 - t[i][j] * value;
    count++;
    if (margin > 0) {
      total += margin;
      return -t[i][j];
    }
    return 0;
  }));
  return {
    loss: total / count,
    gradient: gradient.map((row) => row.map((value) => value / count)),
  };
}

const LOSSES = { mse, mae, binaryCrossEntropy, categoricalCrossEntropy, softmaxCrossEntropy, huber, hinge };

/** @param {string} name @returns {Function} */
function resolveLoss(name) {
  if (typeof name === 'function') return name;
  const loss = LOSSES[name];
  if (!loss) throw new RangeError(`unknown loss: ${String(name)}`);
  return loss;
}

/** @param {number[][]} predicted @param {number[][]} target @returns {number} */
export function accuracy(predicted, target) {
  const { p, t } = lossBatches(predicted, target);
  let correct = 0;
  for (let i = 0; i < p.length; i++) {
    if (p[i].length === 1) {
      if ((p[i][0] >= 0.5 ? 1 : 0) === (t[i][0] >= 0.5 ? 1 : 0)) correct++;
    } else {
      let a = 0;
      let b = 0;
      for (let j = 1; j < p[i].length; j++) {
        if (p[i][j] > p[i][a]) a = j;
        if (t[i][j] > t[i][b]) b = j;
      }
      if (a === b) correct++;
    }
  }
  return correct / p.length;
}

/** @param {number[][]} predicted @param {number[][]} target @returns {number} */
export function binaryAccuracy(predicted, target) {
  return accuracy(predicted, target);
}

/** @param {number[][]} predicted @param {number[][]} target @returns {number} */
export function mseMetric(predicted, target) {
  return mse(predicted, target).loss;
}

/** @param {number[]} values @returns {number} */
export function argmax(values) {
  let best = 0;
  for (let i = 1; i < values.length; i++) if (values[i] > values[best]) best = i;
  return best;
}

/** @param {Array<string|number>} values @param {Array<string|number>} [classes] */
export function oneHot(values, classes) {
  if (!Array.isArray(values) || values.length === 0) throw new TypeError('oneHot: expected labels');
  const order = classes ? [...classes].sort() : [...new Set(values)].sort();
  return {
    data: values.map((value) => {
      const index = order.indexOf(value);
      if (index === -1) throw new RangeError(`oneHot: unknown class ${String(value)}`);
      const row = new Array(order.length).fill(0);
      row[index] = 1;
      return row;
    }),
    classes: order,
  };
}

/** Plain 2-D matrix product. @param {number[][]} a @param {number[][]} b @returns {number[][]} */
export function matmul(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || b.length === 0) {
    throw new TypeError('matmul: expected matrices');
  }
  const inner = b.length;
  const width = b[0].length;
  if (a[0].length !== inner) throw new RangeError('matmul: inner dimensions differ');
  return a.map((row, i) => {
    if (row.length !== inner) throw new RangeError('matmul: ragged left matrix');
    const out = new Array(width).fill(0);
    for (let j = 0; j < inner; j++) {
      if (b[j].length !== width) throw new RangeError('matmul: ragged right matrix');
      for (let k = 0; k < width; k++) out[k] += row[j] * b[j][k];
    }
    return out;
  });
}

/** @param {number[][]} a @returns {number[][]} */
export function transpose(a) {
  if (!Array.isArray(a) || a.length === 0) throw new TypeError('transpose: expected a matrix');
  const width = a[0].length;
  return Array.from({ length: width }, (_, j) => a.map((row, i) => {
    if (row.length !== width) throw new RangeError('transpose: ragged matrix');
    return row[j];
  }));
}

/* ---------------------------------------------------------------------------
 * Layers
 * ------------------------------------------------------------------------- */

/** Fully connected layer. */
export class Dense {
  /**
   * @param {number} inputSize
   * @param {number} units
   * @param {{activation?: string, init?: 'he'|'xavier'|'lecun'|'zeros', seed?: number}} [options]
   */
  constructor(inputSize, units, options = {}) {
    this.inputSize = positiveInteger(inputSize, 'Dense.inputSize');
    this.units = positiveInteger(units, 'Dense.units');
    this.activation = options.activation == null ? 'linear' : String(options.activation);
    activationFunction(this.activation === 'softmax' ? 'linear' : this.activation);
    const init = options.init == null ? 'he' : options.init;
    const seed = options.seed == null ? 1 : options.seed;
    if (init === 'zeros') this.weight = new Float64Array(this.inputSize * this.units);
    else if (init === 'he') this.weight = heInitializer(this.inputSize, this.units, seed);
    else if (init === 'xavier') this.weight = xavierInitializer(this.inputSize, this.units, seed);
    else if (init === 'lecun') this.weight = lecunInitializer(this.inputSize, this.units, seed);
    else throw new RangeError(`Dense: unknown init ${String(init)}`);
    this.bias = new Float64Array(this.units);
    this.init = init;
    this.gradWeight = new Float64Array(this.inputSize * this.units);
    this.gradBias = new Float64Array(this.units);
  }

  /** @param {number[][]} input @returns {number[][]} */
  forward(input) {
    const batch = asBatch(input);
    if (batch[0].length !== this.inputSize) {
      throw new RangeError(`Dense: expected ${this.inputSize} inputs, got ${batch[0].length}`);
    }
    this.lastInput = batch.map((row) => row.slice());
    const z = batch.map((row) => {
      const out = new Array(this.units);
      for (let o = 0; o < this.units; o++) {
        let total = this.bias[o];
        for (let i = 0; i < this.inputSize; i++) total += this.weight[o * this.inputSize + i] * row[i];
        out[o] = total;
      }
      return out;
    });
    this.lastZ = z;
    this.lastOutput = applyActivation(this.activation, z);
    return this.lastOutput.map((row) => row.slice());
  }

  /** @param {number[][]} gradOutput @returns {number[][]} */
  backward(gradOutput) {
    if (!this.lastInput) throw new Error('Dense.backward: call forward first');
    const grad = asBatch(gradOutput, 'gradOutput');
    const dz = activationBackward(this.activation, this.lastZ, this.lastOutput, grad);
    const gradInput = this.lastInput.map(() => new Array(this.inputSize).fill(0));
    for (let i = 0; i < this.lastInput.length; i++) {
      for (let o = 0; o < this.units; o++) {
        const g = dz[i][o];
        this.gradBias[o] += g;
        for (let j = 0; j < this.inputSize; j++) {
          this.gradWeight[o * this.inputSize + j] += g * this.lastInput[i][j];
          gradInput[i][j] += g * this.weight[o * this.inputSize + j];
        }
      }
    }
    return gradInput;
  }

  /** @returns {Array<{value: Float64Array, grad: Float64Array}>} */
  params() {
    return [
      { value: this.weight, grad: this.gradWeight },
      { value: this.bias, grad: this.gradBias },
    ];
  }

  /** @returns {object} */
  getConfig() {
    return {
      type: 'Dense', inputSize: this.inputSize, units: this.units,
      activation: this.activation, init: this.init,
    };
  }
}

/** Elementwise activation (or softmax) layer. */
export class Activation {
  /** @param {string} name */
  constructor(name) {
    this.name = String(name);
    activationFunction(this.name === 'softmax' ? 'linear' : this.name);
  }

  /** @param {number[][]} input @returns {number[][]} */
  forward(input) {
    this.lastInput = asBatch(input).map((row) => row.slice());
    this.lastOutput = applyActivation(this.name, this.lastInput);
    return this.lastOutput.map((row) => row.slice());
  }

  /** @param {number[][]} gradOutput @returns {number[][]} */
  backward(gradOutput) {
    if (!this.lastInput) throw new Error('Activation.backward: call forward first');
    return activationBackward(this.name, this.lastInput, this.lastOutput, asBatch(gradOutput, 'gradOutput'));
  }

  /** @returns {Array<{value: Float64Array, grad: Float64Array}>} */
  params() {
    return [];
  }

  getConfig() {
    return { type: 'Activation', name: this.name };
  }
}

/** Inverted dropout. */
export class Dropout {
  /** @param {{rate?: number, seed?: number}} [options] */
  constructor(options = {}) {
    this.rate = options.rate == null ? 0.5 : options.rate;
    if (!(this.rate >= 0 && this.rate < 1)) throw new RangeError('Dropout: rate must be in [0, 1)');
    this.seed = options.seed == null ? 1 : options.seed;
    this.random = mulberry32(this.seed);
  }

  /** @param {number[][]} input @param {boolean} [training] @returns {number[][]} */
  forward(input, training = true) {
    const batch = asBatch(input);
    if (!training || this.rate === 0) {
      this.lastMask = null;
      return batch.map((row) => row.slice());
    }
    const scale = 1 / (1 - this.rate);
    this.lastMask = batch.map((row) => row.map(() => (this.random() >= this.rate ? scale : 0)));
    return batch.map((row, i) => row.map((value, j) => value * this.lastMask[i][j]));
  }

  /** @param {number[][]} gradOutput @returns {number[][]} */
  backward(gradOutput) {
    const grad = asBatch(gradOutput, 'gradOutput');
    if (!this.lastMask) return grad.map((row) => row.slice());
    return grad.map((row, i) => row.map((value, j) => value * this.lastMask[i][j]));
  }

  params() {
    return [];
  }

  getConfig() {
    return { type: 'Dropout', rate: this.rate, seed: this.seed };
  }
}

/** Per-feature batch normalisation with running statistics for evaluation. */
export class BatchNorm {
  /** @param {number} size @param {{momentum?: number, epsilon?: number}} [options] */
  constructor(size, options = {}) {
    this.size = positiveInteger(size, 'BatchNorm.size');
    this.momentum = options.momentum == null ? 0.9 : options.momentum;
    this.epsilon = options.epsilon == null ? 1e-5 : options.epsilon;
    this.gamma = new Float64Array(this.size).fill(1);
    this.beta = new Float64Array(this.size);
    this.gradGamma = new Float64Array(this.size);
    this.gradBeta = new Float64Array(this.size);
    this.runningMean = new Float64Array(this.size);
    this.runningVariance = new Float64Array(this.size).fill(1);
  }

  /** @param {number[][]} input @param {boolean} [training] @returns {number[][]} */
  forward(input, training = true) {
    const batch = asBatch(input);
    if (batch[0].length !== this.size) {
      throw new RangeError(`BatchNorm: expected ${this.size} features, got ${batch[0].length}`);
    }
    this.lastInput = batch.map((row) => row.slice());
    const count = batch.length;
    this.lastMean = new Array(this.size).fill(0);
    this.lastVariance = new Array(this.size).fill(0);
    this.lastInvStd = new Array(this.size).fill(1);
    this.lastXhat = batch.map(() => new Array(this.size).fill(0));
    if (training) {
      for (const row of batch) for (let j = 0; j < this.size; j++) this.lastMean[j] += row[j];
      for (let j = 0; j < this.size; j++) this.lastMean[j] /= count;
      for (const row of batch) {
        for (let j = 0; j < this.size; j++) this.lastVariance[j] += (row[j] - this.lastMean[j]) ** 2;
      }
      for (let j = 0; j < this.size; j++) this.lastVariance[j] /= count;
      const unbiased = count > 1 ? count / (count - 1) : 1;
      for (let j = 0; j < this.size; j++) {
        this.runningMean[j] = this.momentum * this.runningMean[j] + (1 - this.momentum) * this.lastMean[j];
        this.runningVariance[j] = this.momentum * this.runningVariance[j]
          + (1 - this.momentum) * this.lastVariance[j] * unbiased;
        this.lastInvStd[j] = 1 / sqrt(this.lastVariance[j] + this.epsilon);
      }
    } else {
      for (let j = 0; j < this.size; j++) {
        this.lastMean[j] = this.runningMean[j];
        this.lastVariance[j] = this.runningVariance[j];
        this.lastInvStd[j] = 1 / sqrt(this.runningVariance[j] + this.epsilon);
      }
    }
    return batch.map((row, i) => row.map((value, j) => {
      const xhat = (value - this.lastMean[j]) * this.lastInvStd[j];
      this.lastXhat[i][j] = xhat;
      return this.gamma[j] * xhat + this.beta[j];
    }));
  }

  /** @param {number[][]} gradOutput @returns {number[][]} */
  backward(gradOutput) {
    if (!this.lastInput) throw new Error('BatchNorm.backward: call forward first');
    const grad = asBatch(gradOutput, 'gradOutput');
    const count = grad.length;
    const gradInput = grad.map(() => new Array(this.size).fill(0));
    const sumGrad = new Array(this.size).fill(0);
    const sumGradXhat = new Array(this.size).fill(0);
    for (let j = 0; j < this.size; j++) {
      for (let i = 0; i < count; i++) {
        this.gradGamma[j] += grad[i][j] * this.lastXhat[i][j];
        this.gradBeta[j] += grad[i][j];
        sumGrad[j] += grad[i][j];
        sumGradXhat[j] += grad[i][j] * this.lastXhat[i][j];
      }
    }
    for (let i = 0; i < count; i++) {
      for (let j = 0; j < this.size; j++) {
        const dxhat = grad[i][j] * this.gamma[j];
        gradInput[i][j] = (this.lastInvStd[j] / count)
          * (count * dxhat - sumGrad[j] - this.lastXhat[i][j] * sumGradXhat[j]);
      }
    }
    return gradInput;
  }

  params() {
    return [
      { value: this.gamma, grad: this.gradGamma },
      { value: this.beta, grad: this.gradBeta },
    ];
  }

  getConfig() {
    return { type: 'BatchNorm', size: this.size, momentum: this.momentum, epsilon: this.epsilon };
  }
}

/** 2-D convolution over flattened CHW samples, implemented with im2col. */
export class Conv2D {
  /**
   * @param {number} inputChannels
   * @param {number} inputHeight
   * @param {number} inputWidth
   * @param {number} filters
   * @param {number} [kernelSize]
   * @param {{stride?: number, padding?: 'valid'|'same', seed?: number}} [options]
   */
  constructor(inputChannels, inputHeight, inputWidth, filters, kernelSize = 3, options = {}) {
    this.inputChannels = positiveInteger(inputChannels, 'Conv2D.inputChannels');
    this.inputHeight = positiveInteger(inputHeight, 'Conv2D.inputHeight');
    this.inputWidth = positiveInteger(inputWidth, 'Conv2D.inputWidth');
    this.filters = positiveInteger(filters, 'Conv2D.filters');
    this.kernelSize = positiveInteger(kernelSize, 'Conv2D.kernelSize');
    this.stride = options.stride == null ? 1 : positiveInteger(options.stride, 'stride');
    this.padding = options.padding == null ? 'valid' : String(options.padding);
    if (this.padding !== 'valid' && this.padding !== 'same') {
      throw new RangeError("Conv2D: padding must be 'valid' or 'same'");
    }
    if (this.padding === 'same') {
      this.outHeight = ceil(this.inputHeight / this.stride);
      this.outWidth = ceil(this.inputWidth / this.stride);
      this.padHeight = mathMax((this.outHeight - 1) * this.stride + this.kernelSize - this.inputHeight, 0);
      this.padWidth = mathMax((this.outWidth - 1) * this.stride + this.kernelSize - this.inputWidth, 0);
    } else {
      this.outHeight = floor((this.inputHeight - this.kernelSize) / this.stride) + 1;
      this.outWidth = floor((this.inputWidth - this.kernelSize) / this.stride) + 1;
      this.padHeight = 0;
      this.padWidth = 0;
    }
    if (this.outHeight <= 0 || this.outWidth <= 0) {
      throw new RangeError('Conv2D: kernel does not fit the input');
    }
    this.padTop = floor(this.padHeight / 2);
    this.padLeft = floor(this.padWidth / 2);
    this.patchSize = this.inputChannels * this.kernelSize * this.kernelSize;
    this.seed = options.seed == null ? 1 : options.seed;
    this.weight = heInitializer(this.patchSize, this.filters, this.seed);
    this.bias = new Float64Array(this.filters);
    this.gradWeight = new Float64Array(this.patchSize * this.filters);
    this.gradBias = new Float64Array(this.filters);
  }

  /** @param {number[]} row @param {string} name @returns {number[][][]} */
  padRow(row, name) {
    const { inputChannels, inputHeight, inputWidth, padTop, padLeft } = this;
    const height = inputHeight + this.padHeight;
    const width = inputWidth + this.padWidth;
    const image = Array.from({ length: inputChannels }, () =>
      Array.from({ length: height }, () => new Array(width).fill(0)));
    for (let c = 0; c < inputChannels; c++) {
      for (let y = 0; y < inputHeight; y++) {
        for (let x = 0; x < inputWidth; x++) {
          image[c][y + padTop][x + padLeft] = row[(c * inputHeight + y) * inputWidth + x];
        }
      }
    }
    return image;
  }

  /** @param {number[][]} input @returns {number[][]} */
  forward(input) {
    const batch = asBatch(input);
    const expected = this.inputChannels * this.inputHeight * this.inputWidth;
    if (batch[0].length !== expected) {
      throw new RangeError(`Conv2D: expected ${expected} inputs, got ${batch[0].length}`);
    }
    this.lastInput = batch.map((row) => row.slice());
    this.lastCols = [];
    const outputWidth = this.filters * this.outHeight * this.outWidth;
    return batch.map((row) => {
      const image = this.padRow(row, 'Conv2D.forward');
      const positions = this.outHeight * this.outWidth;
      const cols = new Float64Array(positions * this.patchSize);
      for (let oy = 0; oy < this.outHeight; oy++) {
        for (let ox = 0; ox < this.outWidth; ox++) {
          const position = oy * this.outWidth + ox;
          for (let c = 0; c < this.inputChannels; c++) {
            for (let ky = 0; ky < this.kernelSize; ky++) {
              for (let kx = 0; kx < this.kernelSize; kx++) {
                const iy = oy * this.stride + ky;
                const ix = ox * this.stride + kx;
                if (iy >= 0 && iy < image[0].length && ix >= 0 && ix < image[0][0].length) {
                  cols[position * this.patchSize + (c * this.kernelSize + ky) * this.kernelSize + kx]
                    = image[c][iy][ix];
                }
              }
            }
          }
        }
      }
      this.lastCols.push(cols);
      const out = new Array(outputWidth);
      for (let f = 0; f < this.filters; f++) {
        for (let position = 0; position < positions; position++) {
          let total = this.bias[f];
          for (let k = 0; k < this.patchSize; k++) {
            total += this.weight[f * this.patchSize + k] * cols[position * this.patchSize + k];
          }
          out[(f * this.outHeight + position / this.outWidth | 0) * this.outWidth
            + (position % this.outWidth)] = total;
        }
      }
      return out;
    });
  }

  /** @param {number[][]} gradOutput @returns {number[][]} */
  backward(gradOutput) {
    if (!this.lastInput) throw new Error('Conv2D.backward: call forward first');
    const grad = asBatch(gradOutput, 'gradOutput');
    const positions = this.outHeight * this.outWidth;
    const expected = this.filters * positions;
    const gradInput = this.lastInput.map(() => new Array(this.lastInput[0].length).fill(0));
    for (let b = 0; b < grad.length; b++) {
      if (grad[b].length !== expected) throw new RangeError('Conv2D.backward: output size mismatch');
      const cols = this.lastCols[b];
      const dcols = new Float64Array(positions * this.patchSize);
      for (let f = 0; f < this.filters; f++) {
        for (let position = 0; position < positions; position++) {
          const g = grad[b][f * positions + position];
          this.gradBias[f] += g;
          for (let k = 0; k < this.patchSize; k++) {
            this.gradWeight[f * this.patchSize + k] += g * cols[position * this.patchSize + k];
            dcols[position * this.patchSize + k] += g * this.weight[f * this.patchSize + k];
          }
        }
      }
      const height = this.inputHeight + this.padHeight;
      const width = this.inputWidth + this.padWidth;
      const padded = Array.from({ length: this.inputChannels }, () =>
        Array.from({ length: height }, () => new Array(width).fill(0)));
      for (let oy = 0; oy < this.outHeight; oy++) {
        for (let ox = 0; ox < this.outWidth; ox++) {
          const position = oy * this.outWidth + ox;
          for (let c = 0; c < this.inputChannels; c++) {
            for (let ky = 0; ky < this.kernelSize; ky++) {
              for (let kx = 0; kx < this.kernelSize; kx++) {
                const iy = oy * this.stride + ky;
                const ix = ox * this.stride + kx;
                if (iy >= 0 && iy < height && ix >= 0 && ix < width) {
                  padded[c][iy][ix] += dcols[position * this.patchSize
                    + (c * this.kernelSize + ky) * this.kernelSize + kx];
                }
              }
            }
          }
        }
      }
      for (let c = 0; c < this.inputChannels; c++) {
        for (let y = 0; y < this.inputHeight; y++) {
          for (let x = 0; x < this.inputWidth; x++) {
            gradInput[b][(c * this.inputHeight + y) * this.inputWidth + x]
              = padded[c][y + this.padTop][x + this.padLeft];
          }
        }
      }
    }
    return gradInput;
  }

  params() {
    return [
      { value: this.weight, grad: this.gradWeight },
      { value: this.bias, grad: this.gradBias },
    ];
  }

  getConfig() {
    return {
      type: 'Conv2D', inputChannels: this.inputChannels, inputHeight: this.inputHeight,
      inputWidth: this.inputWidth, filters: this.filters, kernelSize: this.kernelSize,
      stride: this.stride, padding: this.padding, seed: this.seed,
    };
  }
}

/** Max pooling over flattened CHW samples. */
export class MaxPool2D {
  constructor(inputChannels, inputHeight, inputWidth, options = {}) {
    this.inputChannels = positiveInteger(inputChannels, 'MaxPool2D.inputChannels');
    this.inputHeight = positiveInteger(inputHeight, 'MaxPool2D.inputHeight');
    this.inputWidth = positiveInteger(inputWidth, 'MaxPool2D.inputWidth');
    this.size = options.size == null ? 2 : positiveInteger(options.size, 'size');
    this.stride = options.stride == null ? this.size : positiveInteger(options.stride, 'stride');
    this.outHeight = floor((this.inputHeight - this.size) / this.stride) + 1;
    this.outWidth = floor((this.inputWidth - this.size) / this.stride) + 1;
    if (this.outHeight <= 0 || this.outWidth <= 0) throw new RangeError('MaxPool2D: window does not fit');
  }

  forward(input) {
    const batch = asBatch(input);
    const expected = this.inputChannels * this.inputHeight * this.inputWidth;
    if (batch[0].length !== expected) throw new RangeError('MaxPool2D: input size mismatch');
    this.lastShape = [batch.length, batch[0].length];
    this.lastArgmax = [];
    return batch.map((row) => {
      const out = new Array(this.inputChannels * this.outHeight * this.outWidth);
      const argmax = new Int32Array(out.length);
      for (let c = 0; c < this.inputChannels; c++) {
        for (let oy = 0; oy < this.outHeight; oy++) {
          for (let ox = 0; ox < this.outWidth; ox++) {
            let best = -Infinity;
            let bestIndex = 0;
            for (let ky = 0; ky < this.size; ky++) {
              for (let kx = 0; kx < this.size; kx++) {
                const iy = oy * this.stride + ky;
                const ix = ox * this.stride + kx;
                const index = (c * this.inputHeight + iy) * this.inputWidth + ix;
                if (row[index] > best) {
                  best = row[index];
                  bestIndex = index;
                }
              }
            }
            const outIndex = (c * this.outHeight + oy) * this.outWidth + ox;
            out[outIndex] = best;
            argmax[outIndex] = bestIndex;
          }
        }
      }
      this.lastArgmax.push(argmax);
      return out;
    });
  }

  backward(gradOutput) {
    if (!this.lastShape) throw new Error('MaxPool2D.backward: call forward first');
    const grad = asBatch(gradOutput, 'gradOutput');
    return grad.map((row, b) => {
      const out = new Array(this.lastShape[1]).fill(0);
      for (let i = 0; i < row.length; i++) out[this.lastArgmax[b][i]] += row[i];
      return out;
    });
  }

  params() {
    return [];
  }

  getConfig() {
    return {
      type: 'MaxPool2D', inputChannels: this.inputChannels, inputHeight: this.inputHeight,
      inputWidth: this.inputWidth, size: this.size, stride: this.stride,
    };
  }
}

/** Average pooling over flattened CHW samples. */
export class AvgPool2D {
  constructor(inputChannels, inputHeight, inputWidth, options = {}) {
    this.inputChannels = positiveInteger(inputChannels, 'AvgPool2D.inputChannels');
    this.inputHeight = positiveInteger(inputHeight, 'AvgPool2D.inputHeight');
    this.inputWidth = positiveInteger(inputWidth, 'AvgPool2D.inputWidth');
    this.size = options.size == null ? 2 : positiveInteger(options.size, 'size');
    this.stride = options.stride == null ? this.size : positiveInteger(options.stride, 'stride');
    this.outHeight = floor((this.inputHeight - this.size) / this.stride) + 1;
    this.outWidth = floor((this.inputWidth - this.size) / this.stride) + 1;
    if (this.outHeight <= 0 || this.outWidth <= 0) throw new RangeError('AvgPool2D: window does not fit');
  }

  forward(input) {
    const batch = asBatch(input);
    const expected = this.inputChannels * this.inputHeight * this.inputWidth;
    if (batch[0].length !== expected) throw new RangeError('AvgPool2D: input size mismatch');
    this.lastShape = [batch.length, batch[0].length];
    return batch.map((row) => {
      const out = new Array(this.inputChannels * this.outHeight * this.outWidth);
      for (let c = 0; c < this.inputChannels; c++) {
        for (let oy = 0; oy < this.outHeight; oy++) {
          for (let ox = 0; ox < this.outWidth; ox++) {
            let total = 0;
            for (let ky = 0; ky < this.size; ky++) {
              for (let kx = 0; kx < this.size; kx++) {
                total += row[(c * this.inputHeight + oy * this.stride + ky) * this.inputWidth
                  + ox * this.stride + kx];
              }
            }
            out[(c * this.outHeight + oy) * this.outWidth + ox] = total / (this.size * this.size);
          }
        }
      }
      return out;
    });
  }

  backward(gradOutput) {
    if (!this.lastShape) throw new Error('AvgPool2D.backward: call forward first');
    const grad = asBatch(gradOutput, 'gradOutput');
    return grad.map((row) => {
      const out = new Array(this.lastShape[1]).fill(0);
      for (let c = 0; c < this.inputChannels; c++) {
        for (let oy = 0; oy < this.outHeight; oy++) {
          for (let ox = 0; ox < this.outWidth; ox++) {
            const g = row[(c * this.outHeight + oy) * this.outWidth + ox] / (this.size * this.size);
            for (let ky = 0; ky < this.size; ky++) {
              for (let kx = 0; kx < this.size; kx++) {
                out[(c * this.inputHeight + oy * this.stride + ky) * this.inputWidth
                  + ox * this.stride + kx] += g;
              }
            }
          }
        }
      }
      return out;
    });
  }

  params() {
    return [];
  }

  getConfig() {
    return {
      type: 'AvgPool2D', inputChannels: this.inputChannels, inputHeight: this.inputHeight,
      inputWidth: this.inputWidth, size: this.size, stride: this.stride,
    };
  }
}

/** Global average pooling over channels. */
export class GlobalAvgPool {
  constructor(inputChannels, inputHeight, inputWidth) {
    this.inputChannels = positiveInteger(inputChannels, 'GlobalAvgPool.inputChannels');
    this.inputHeight = positiveInteger(inputHeight, 'GlobalAvgPool.inputHeight');
    this.inputWidth = positiveInteger(inputWidth, 'GlobalAvgPool.inputWidth');
  }

  forward(input) {
    const batch = asBatch(input);
    const expected = this.inputChannels * this.inputHeight * this.inputWidth;
    if (batch[0].length !== expected) throw new RangeError('GlobalAvgPool: input size mismatch');
    return batch.map((row) => {
      const out = new Array(this.inputChannels).fill(0);
      for (let c = 0; c < this.inputChannels; c++) {
        let total = 0;
        for (let i = 0; i < this.inputHeight * this.inputWidth; i++) {
          total += row[c * this.inputHeight * this.inputWidth + i];
        }
        out[c] = total / (this.inputHeight * this.inputWidth);
      }
      return out;
    });
  }

  backward(gradOutput) {
    const grad = asBatch(gradOutput, 'gradOutput');
    return grad.map((row) => {
      const out = new Array(this.inputChannels * this.inputHeight * this.inputWidth).fill(0);
      for (let c = 0; c < this.inputChannels; c++) {
        const g = row[c] / (this.inputHeight * this.inputWidth);
        for (let i = 0; i < this.inputHeight * this.inputWidth; i++) {
          out[c * this.inputHeight * this.inputWidth + i] = g;
        }
      }
      return out;
    });
  }

  params() {
    return [];
  }

  getConfig() {
    return {
      type: 'GlobalAvgPool', inputChannels: this.inputChannels,
      inputHeight: this.inputHeight, inputWidth: this.inputWidth,
    };
  }
}

/** Reshape marker. Internally every layer works on flat rows, so this copies. */
export class Flatten {
  constructor(inputSize = null) {
    if (inputSize != null) positiveInteger(inputSize, 'Flatten.inputSize');
    this.inputSize = inputSize;
  }

  forward(input) {
    return asBatch(input).map((row) => row.slice());
  }

  backward(gradOutput) {
    return asBatch(gradOutput, 'gradOutput').map((row) => row.slice());
  }

  params() {
    return [];
  }

  getConfig() {
    return { type: 'Flatten', inputSize: this.inputSize };
  }
}

/** Many-to-one vanilla RNN over flattened sequences. */
export class SimpleRNN {
  /**
   * @param {number} inputSize per-step input size
   * @param {number} units
   * @param {{activation?: 'tanh'|'relu'|'sigmoid', seed?: number}} [options]
   */
  constructor(inputSize, units, options = {}) {
    this.inputSize = positiveInteger(inputSize, 'SimpleRNN.inputSize');
    this.units = positiveInteger(units, 'SimpleRNN.units');
    this.activation = options.activation == null ? 'tanh' : String(options.activation);
    if (!['tanh', 'relu', 'sigmoid'].includes(this.activation)) {
      throw new RangeError("SimpleRNN: activation must be 'tanh', 'relu' or 'sigmoid'");
    }
    const seed = options.seed == null ? 1 : options.seed;
    this.weightInput = xavierInitializer(this.inputSize, this.units, seed);
    this.weightHidden = xavierInitializer(this.units, this.units, seed + 1);
    this.bias = new Float64Array(this.units);
    this.gradWeightInput = new Float64Array(this.units * this.inputSize);
    this.gradWeightHidden = new Float64Array(this.units * this.units);
    this.gradBias = new Float64Array(this.units);
  }

  /** @param {number[][]} input @returns {number[][]} */
  forward(input) {
    const batch = asBatch(input);
    if (batch[0].length % this.inputSize !== 0) {
      throw new RangeError('SimpleRNN: input length is not a multiple of inputSize');
    }
    this.steps = batch[0].length / this.inputSize;
    this.lastInput = batch.map((row) => row.slice());
    const outputs = [];
    this.lastStates = [];
    this.lastZ = [];
    for (const row of batch) {
      let hidden = new Float64Array(this.units);
      const states = [hidden.slice()];
      const zs = [];
      for (let t = 0; t < this.steps; t++) {
        const z = new Float64Array(this.units);
        for (let u = 0; u < this.units; u++) {
          let total = this.bias[u];
          for (let i = 0; i < this.inputSize; i++) {
            total += this.weightInput[u * this.inputSize + i] * row[t * this.inputSize + i];
          }
          for (let h = 0; h < this.units; h++) {
            total += this.weightHidden[u * this.units + h] * hidden[h];
          }
          z[u] = total;
        }
        const next = new Float64Array(this.units);
        for (let u = 0; u < this.units; u++) {
          next[u] = this.activation === 'tanh' ? tanh(z[u])
            : this.activation === 'sigmoid' ? sigmoid(z[u]) : relu(z[u]);
        }
        states.push(next);
        zs.push(Array.from(z));
        hidden = next;
      }
      outputs.push(Array.from(hidden));
      this.lastStates.push(states);
      this.lastZ.push(zs);
    }
    return outputs;
  }

  backward(gradOutput) {
    if (!this.lastInput) throw new Error('SimpleRNN.backward: call forward first');
    const grad = asBatch(gradOutput, 'gradOutput');
    if (grad[0].length !== this.units) throw new RangeError('SimpleRNN.backward: output size mismatch');
    return grad.map((gradRow, b) => {
      const inputRow = this.lastInput[b];
      const states = this.lastStates[b];
      const zs = this.lastZ[b];
      const gradInput = new Array(inputRow.length).fill(0);
      let dhNext = new Float64Array(this.units);
      for (let t = this.steps - 1; t >= 0; t--) {
        const dh = new Float64Array(this.units);
        for (let u = 0; u < this.units; u++) {
          dh[u] = dhNext[u] + (t === this.steps - 1 ? gradRow[u] : 0);
        }
        const dz = new Float64Array(this.units);
        for (let u = 0; u < this.units; u++) {
          const state = states[t + 1][u];
          const derivative = this.activation === 'tanh' ? 1 - state * state
            : this.activation === 'sigmoid' ? state * (1 - state) : zs[t][u] > 0 ? 1 : 0;
          dz[u] = dh[u] * derivative;
          this.gradBias[u] += dz[u];
        }
        for (let u = 0; u < this.units; u++) {
          for (let i = 0; i < this.inputSize; i++) {
            this.gradWeightInput[u * this.inputSize + i] += dz[u] * inputRow[t * this.inputSize + i];
          }
          for (let h = 0; h < this.units; h++) {
            this.gradWeightHidden[u * this.units + h] += dz[u] * states[t][h];
          }
        }
        const nextDh = new Float64Array(this.units);
        for (let h = 0; h < this.units; h++) {
          for (let u = 0; u < this.units; u++) {
            nextDh[h] += this.weightHidden[u * this.units + h] * dz[u];
          }
        }
        for (let i = 0; i < this.inputSize; i++) {
          for (let u = 0; u < this.units; u++) {
            gradInput[t * this.inputSize + i] += this.weightInput[u * this.inputSize + i] * dz[u];
          }
        }
        dhNext = nextDh;
      }
      return gradInput;
    });
  }

  params() {
    return [
      { value: this.weightInput, grad: this.gradWeightInput },
      { value: this.weightHidden, grad: this.gradWeightHidden },
      { value: this.bias, grad: this.gradBias },
    ];
  }

  getConfig() {
    return { type: 'SimpleRNN', inputSize: this.inputSize, units: this.units, activation: this.activation };
  }
}

/** @param {object} config @returns {object} */
function createLayer(config) {
  switch (config.type) {
    case 'Dense': return new Dense(config.inputSize, config.units, config);
    case 'Activation': return new Activation(config.name);
    case 'Dropout': return new Dropout(config);
    case 'BatchNorm': return new BatchNorm(config.size, config);
    case 'Conv2D':
      return new Conv2D(config.inputChannels, config.inputHeight, config.inputWidth,
        config.filters, config.kernelSize, config);
    case 'MaxPool2D': return new MaxPool2D(config.inputChannels, config.inputHeight, config.inputWidth, config);
    case 'AvgPool2D': return new AvgPool2D(config.inputChannels, config.inputHeight, config.inputWidth, config);
    case 'GlobalAvgPool':
      return new GlobalAvgPool(config.inputChannels, config.inputHeight, config.inputWidth);
    case 'Flatten': return new Flatten(config.inputSize);
    case 'SimpleRNN': return new SimpleRNN(config.inputSize, config.units, config);
    default: throw new RangeError(`createLayer: unknown layer ${String(config.type)}`);
  }
}

/* ---------------------------------------------------------------------------
 * Optimizers and schedules
 * ------------------------------------------------------------------------- */

/** Vanilla or momentum SGD. */
export class SGD {
  constructor(options = {}) {
    this.learningRate = options.learningRate == null ? 0.01 : options.learningRate;
    this.momentum = options.momentum == null ? 0 : options.momentum;
    this.nesterov = Boolean(options.nesterov);
    this.state = new Map();
  }

  /** @param {Array<{value: Float64Array, grad: Float64Array}>} parameters */
  update(parameters) {
    for (const parameter of parameters) {
      let velocity = this.state.get(parameter.value);
      if (!velocity) {
        velocity = new Float64Array(parameter.value.length);
        this.state.set(parameter.value, velocity);
      }
      for (let i = 0; i < parameter.value.length; i++) {
        const g = parameter.grad[i];
        velocity[i] = this.momentum * velocity[i] + g;
        const step = this.nesterov ? g + this.momentum * velocity[i] : velocity[i];
        parameter.value[i] -= this.learningRate * step;
        parameter.grad[i] = 0;
      }
    }
  }
}

/** AdaGrad. */
export class AdaGrad {
  constructor(options = {}) {
    this.learningRate = options.learningRate == null ? 0.01 : options.learningRate;
    this.epsilon = options.epsilon == null ? 1e-8 : options.epsilon;
    this.state = new Map();
  }

  update(parameters) {
    for (const parameter of parameters) {
      let accum = this.state.get(parameter.value);
      if (!accum) {
        accum = new Float64Array(parameter.value.length);
        this.state.set(parameter.value, accum);
      }
      for (let i = 0; i < parameter.value.length; i++) {
        accum[i] += parameter.grad[i] * parameter.grad[i];
        parameter.value[i] -= (this.learningRate * parameter.grad[i]) / (sqrt(accum[i]) + this.epsilon);
        parameter.grad[i] = 0;
      }
    }
  }
}

/** RMSProp. */
export class RMSProp {
  constructor(options = {}) {
    this.learningRate = options.learningRate == null ? 0.001 : options.learningRate;
    this.decay = options.decay == null ? 0.9 : options.decay;
    this.epsilon = options.epsilon == null ? 1e-8 : options.epsilon;
    this.state = new Map();
  }

  update(parameters) {
    for (const parameter of parameters) {
      let accum = this.state.get(parameter.value);
      if (!accum) {
        accum = new Float64Array(parameter.value.length);
        this.state.set(parameter.value, accum);
      }
      for (let i = 0; i < parameter.value.length; i++) {
        accum[i] = this.decay * accum[i] + (1 - this.decay) * parameter.grad[i] * parameter.grad[i];
        parameter.value[i] -= (this.learningRate * parameter.grad[i]) / (sqrt(accum[i]) + this.epsilon);
        parameter.grad[i] = 0;
      }
    }
  }
}

/** Adam. */
export class Adam {
  constructor(options = {}) {
    this.learningRate = options.learningRate == null ? 0.001 : options.learningRate;
    this.beta1 = options.beta1 == null ? 0.9 : options.beta1;
    this.beta2 = options.beta2 == null ? 0.999 : options.beta2;
    this.epsilon = options.epsilon == null ? 1e-8 : options.epsilon;
    this.weightDecay = 0;
    this.state = new Map();
  }

  update(parameters) {
    for (const parameter of parameters) {
      let state = this.state.get(parameter.value);
      if (!state) {
        state = { m: new Float64Array(parameter.value.length), v: new Float64Array(parameter.value.length), t: 0 };
        this.state.set(parameter.value, state);
      }
      state.t++;
      for (let i = 0; i < parameter.value.length; i++) {
        const g = parameter.grad[i];
        state.m[i] = this.beta1 * state.m[i] + (1 - this.beta1) * g;
        state.v[i] = this.beta2 * state.v[i] + (1 - this.beta2) * g * g;
        const mHat = state.m[i] / (1 - this.beta1 ** state.t);
        const vHat = state.v[i] / (1 - this.beta2 ** state.t);
        parameter.value[i] -= (this.learningRate * mHat) / (sqrt(vHat) + this.epsilon);
        if (this.weightDecay) parameter.value[i] -= this.learningRate * this.weightDecay * parameter.value[i];
        parameter.grad[i] = 0;
      }
    }
  }
}

/** Adam with decoupled weight decay. */
export class AdamW extends Adam {
  constructor(options = {}) {
    super(options);
    this.weightDecay = options.weightDecay == null ? 0.01 : options.weightDecay;
  }
}

/** Scale gradients down to an L2 norm budget. */
export function gradientClipL2(parameters, maxNorm) {
  if (!(maxNorm > 0)) throw new RangeError('gradientClipL2: maxNorm must be positive');
  let squared = 0;
  for (const parameter of parameters) {
    for (const value of parameter.grad) squared += value * value;
  }
  const norm = sqrt(squared);
  if (norm <= maxNorm) return norm;
  const scale = maxNorm / norm;
  for (const parameter of parameters) {
    for (let i = 0; i < parameter.grad.length; i++) parameter.grad[i] *= scale;
  }
  return norm;
}

/** @param {number} learningRate @returns {(epoch: number) => number} */
export function constantSchedule(learningRate) {
  return () => learningRate;
}

/** @param {{initial: number, drop?: number, every?: number}} options */
export function stepDecay(options) {
  const initial = finite(options.initial, 'initial');
  const drop = options.drop == null ? 0.5 : options.drop;
  const every = options.every == null ? 10 : positiveInteger(options.every, 'every');
  return (epoch) => initial * drop ** floor(epoch / every);
}

/** @param {{initial: number, min?: number, epochs: number}} options */
export function cosineAnnealing(options) {
  const initial = finite(options.initial, 'initial');
  const min = options.min == null ? 0 : finite(options.min, 'min');
  const epochs = positiveInteger(options.epochs, 'epochs');
  return (epoch) => min + (initial - min) * 0.5 * (1 + cos((PI * mathMin(epoch, epochs)) / epochs));
}

/* ---------------------------------------------------------------------------
 * Sequential model
 * ------------------------------------------------------------------------- */

/** Ordered stack of layers with a training loop. */
export class Sequential {
  constructor() {
    this.layers = [];
    this.loss = null;
    this.lossName = null;
    this.optimizer = null;
  }

  /** @param {object} layer @returns {this} */
  add(layer) {
    if (!layer || typeof layer.forward !== 'function' || typeof layer.backward !== 'function') {
      throw new TypeError('Sequential.add: expected a layer with forward/backward');
    }
    this.layers.push(layer);
    return this;
  }

  /** @param {{loss: string|Function, optimizer: object, metrics?: string[]}} options @returns {this} */
  compile(options) {
    if (!options || options.loss == null) throw new TypeError('Sequential.compile: loss is required');
    this.loss = resolveLoss(options.loss);
    this.lossName = typeof options.loss === 'function' ? 'custom' : options.loss;
    if (!options.optimizer || typeof options.optimizer.update !== 'function') {
      throw new TypeError('Sequential.compile: optimizer with update() is required');
    }
    this.optimizer = options.optimizer;
    return this;
  }

  /** @param {number[][]} input @returns {number[][]} */
  forward(input) {
    let current = input;
    for (const layer of this.layers) current = layer.forward(current, true);
    return current;
  }

  /** @param {number[][]} input @param {boolean} training @returns {number[][]} */
  forwardMode(input, training) {
    let current = input;
    for (const layer of this.layers) current = layer.forward(current, training);
    return current;
  }

  /** @param {Array<{value: Float64Array, grad: Float64Array}>} parameters */
  zeroGradients(parameters) {
    for (const parameter of parameters) parameter.grad.fill(0);
  }

  /**
   * Train the model.
   * @param {number[][]} X
   * @param {number[]|number[][]} y
   * @param {{epochs?: number, batchSize?: number, shuffle?: boolean, seed?: number,
   *          validationSplit?: number, patience?: number, minDelta?: number,
   *          restoreBest?: boolean, clipNorm?: number,
   *          callbacks?: {onEpochEnd?: Function}}} [options]
   */
  fit(X, y, options = {}) {
    if (!this.loss || !this.optimizer) throw new Error('Sequential.fit: call compile first');
    const data = asBatch(X, 'X');
    const targets = Array.isArray(y) && Array.isArray(y[0])
      ? asBatch(y, 'y')
      : asBatch(asVector(y, 'y').map((value) => [value]), 'y');
    if (data.length !== targets.length) throw new RangeError('Sequential.fit: X and y differ in length');
    const epochs = options.epochs == null ? 10 : positiveInteger(options.epochs, 'epochs');
    const batchSize = options.batchSize == null ? 32 : positiveInteger(options.batchSize, 'batchSize');
    const shuffle = options.shuffle !== false;
    const validationSplit = options.validationSplit == null ? 0 : options.validationSplit;
    if (!(validationSplit >= 0 && validationSplit < 0.9)) {
      throw new RangeError('Sequential.fit: validationSplit must be in [0, 0.9)');
    }
    const random = mulberry32(options.seed == null ? 1 : options.seed);
    const validationCount = validationSplit === 0 ? 0 : mathMax(1, round(data.length * validationSplit));
    if (validationCount >= data.length) throw new RangeError('Sequential.fit: validationSplit leaves no training rows');
    const trainX = data.slice(0, data.length - validationCount);
    const trainY = targets.slice(0, data.length - validationCount);
    const valX = validationCount ? data.slice(data.length - validationCount) : [];
    const valY = validationCount ? targets.slice(data.length - validationCount) : [];
    const history = { loss: [], accuracy: [], valLoss: [], valAccuracy: [] };
    const patience = options.patience == null ? 0 : options.patience;
    const minDelta = options.minDelta == null ? 1e-4 : options.minDelta;
    let bestLoss = Infinity;
    let bestParameters = null;
    let stale = 0;
    const parameters = () => this.layers.flatMap((layer) => layer.params());
    for (let epoch = 0; epoch < epochs; epoch++) {
      if (typeof this.optimizer.schedule === 'function') {
        this.optimizer.learningRate = this.optimizer.schedule(epoch);
      }
      const order = trainX.map((_, i) => i);
      if (shuffle) {
        for (let i = order.length - 1; i > 0; i--) {
          const j = floor(random() * (i + 1));
          const tmp = order[i];
          order[i] = order[j];
          order[j] = tmp;
        }
      }
      let epochLoss = 0;
      let epochCount = 0;
      for (let start = 0; start < order.length; start += batchSize) {
        const indices = order.slice(start, start + batchSize);
        const batchX = indices.map((i) => trainX[i]);
        const batchY = indices.map((i) => trainY[i]);
        const predicted = this.forwardMode(batchX, true);
        const { loss, gradient } = this.loss(predicted, batchY);
        let grad = gradient;
        for (let l = this.layers.length - 1; l >= 0; l--) grad = this.layers[l].backward(grad);
        const batchParameters = parameters();
        if (options.clipNorm) gradientClipL2(batchParameters, options.clipNorm);
        this.optimizer.update(batchParameters);
        epochLoss += loss * indices.length;
        epochCount += indices.length;
      }
      history.loss.push(epochLoss / epochCount);
      history.accuracy.push(this.accuracyOn(trainX, trainY));
      if (validationCount) {
        const evaluated = this.evaluate(valX, valY);
        history.valLoss.push(evaluated.loss);
        history.valAccuracy.push(evaluated.accuracy);
      } else {
        history.valLoss.push(NaN);
        history.valAccuracy.push(NaN);
      }
      const monitored = validationCount ? history.valLoss[history.valLoss.length - 1] : history.loss[history.loss.length - 1];
      if (options.callbacks && typeof options.callbacks.onEpochEnd === 'function') {
        options.callbacks.onEpochEnd({
          epoch, loss: history.loss[epoch], accuracy: history.accuracy[epoch],
          valLoss: history.valLoss[epoch], valAccuracy: history.valAccuracy[epoch],
        });
      }
      if (patience > 0) {
        if (monitored < bestLoss - minDelta) {
          bestLoss = monitored;
          stale = 0;
          bestParameters = parameters().map((parameter) => Float64Array.from(parameter.value));
        } else {
          stale++;
          if (stale >= patience) break;
        }
      }
    }
    if (patience > 0 && options.restoreBest !== false && bestParameters) {
      const current = parameters();
      for (let i = 0; i < current.length; i++) current[i].value.set(bestParameters[i]);
    }
    return { history, epochs: history.loss.length };
  }

  /** @param {number[][]} input @returns {number[][]} */
  lastOutputFor(input) {
    let current = input;
    for (const layer of this.layers) current = layer.forward(current, true);
    this.lastOutput = current;
    return current;
  }

  /** @param {number[][]} X @param {number[][]} y @returns {number} */
  accuracyOn(X, y) {
    if (this.lossName === 'mse' || this.lossName === 'mae' || this.lossName === 'huber') return NaN;
    return accuracy(this.forwardMode(X, false), y);
  }

  /** @param {number[][]} X @param {number[][]} y @returns {{loss: number, accuracy: number}} */
  evaluate(X, y) {
    if (!this.loss) throw new Error('Sequential.evaluate: call compile first');
    const data = asBatch(X, 'X');
    const targets = Array.isArray(y) && Array.isArray(y[0])
      ? asBatch(y, 'y')
      : asBatch(asVector(y, 'y').map((value) => [value]), 'y');
    if (data.length !== targets.length) throw new RangeError('Sequential.evaluate: X and y differ in length');
    const predicted = this.forwardMode(data, false);
    return {
      loss: this.loss(predicted, targets).loss,
      accuracy: this.accuracyOn(data, targets),
    };
  }

  /** @param {number[]} sample @returns {number|number[]} */
  predict(sample) {
    if (this.layers.length === 0) throw new Error('Sequential.predict: add layers first');
    const out = this.forwardMode([asVector(sample, 'sample')], false)[0];
    return out.length === 1 ? out[0] : out;
  }

  /** @param {number[][]} X @returns {Array<number|number[]>} */
  predictBatch(X) {
    const data = asBatch(X, 'X');
    return this.forwardMode(data, false).map((row) => (row.length === 1 ? row[0] : row));
  }

  /** @returns {number} */
  countParams() {
    return this.layers.reduce(
      (total, layer) => total + layer.params().reduce((sum, parameter) => sum + parameter.value.length, 0),
      0,
    );
  }

  /** @returns {object} */
  toArray() {
    return {
      version: 1,
      layers: this.layers.map((layer) => ({
        config: layer.getConfig(),
        parameters: layer.params().map((parameter) => Array.from(parameter.value)),
      })),
    };
  }

  /** @param {object} data @returns {Sequential} */
  static fromArray(data) {
    if (!data || !Array.isArray(data.layers)) throw new TypeError('Sequential.fromArray: invalid checkpoint');
    const model = new Sequential();
    for (const entry of data.layers) {
      const layer = createLayer(entry.config);
      const parameters = layer.params();
      if (!Array.isArray(entry.parameters) || entry.parameters.length !== parameters.length) {
        throw new RangeError('Sequential.fromArray: parameter count mismatch');
      }
      parameters.forEach((parameter, i) => {
        const values = entry.parameters[i];
        if (!Array.isArray(values) || values.length !== parameter.value.length) {
          throw new RangeError('Sequential.fromArray: parameter size mismatch');
        }
        parameter.value.set(values);
      });
      model.add(layer);
    }
    return model;
  }
}
