/**
 * Classical machine learning for the portable standard library.
 *
 * Everything here is pure arithmetic over arrays: no native code, no model
 * files and no hidden global state. Fitted estimators are small classes with
 * `fit`/`predict` methods; preprocessing transformers follow the same
 * `fit`/`transform`/`fitTransform`/`inverseTransform` shape.
 *
 * Data conventions:
 *   - `X` is a non-empty array of feature rows (arrays or typed arrays).
 *   - `y` is a separate label or target array with one entry per row.
 *   - Classification labels may be numbers or strings; classes are sorted and
 *     returned as `classes` by the estimators.
 *
 * Determinism: anything that samples takes a `seed` option (mulberry32), so a
 * fixed seed reproduces centroids, forests and train/test splits exactly.
 * Shapes, ragged matrices, non-finite values and empty inputs throw; nothing
 * silently returns a zero prediction.
 */

import {
  PI, abs, exp, floor, imul, log, log2, max as mathMax, min as mathMin, round,
  sign, sqrt,
} from './libm.js';

/** @param {unknown} value @param {string} name @returns {number} */
function finite(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${name}: expected a finite number`);
  }
  return value;
}

/**
 * Validate a feature matrix and return plain rows.
 * @param {ArrayLike<ArrayLike<number>>} X
 * @param {string} [name]
 * @returns {number[][]}
 */
function matrix(X, name = 'X') {
  if (!X || typeof X.length !== 'number' || X.length === 0) {
    throw new TypeError(`${name}: expected a non-empty matrix`);
  }
  const width = X[0] && X[0].length;
  if (!width) throw new RangeError(`${name}: feature rows are empty`);
  const out = new Array(X.length);
  for (let i = 0; i < X.length; i++) {
    const row = X[i];
    if (!row || row.length !== width) throw new RangeError(`${name}: ragged feature rows`);
    const copy = new Array(width);
    for (let j = 0; j < width; j++) copy[j] = finite(row[j], `${name}[${i}][${j}]`);
    out[i] = copy;
  }
  return out;
}

/** @param {ArrayLike<number>} values @param {string} [name] @returns {number[]} */
function vector(values, name = 'y') {
  if (!values || typeof values.length !== 'number') throw new TypeError(`${name}: expected an array`);
  const out = new Array(values.length);
  for (let i = 0; i < values.length; i++) out[i] = finite(values[i], `${name}[${i}]`);
  return out;
}

/** @param {ArrayLike<unknown>} values @param {string} [name] @returns {unknown[]} */
function labels(values, name = 'y') {
  if (!values || typeof values.length !== 'number' || values.length === 0) {
    throw new TypeError(`${name}: expected a non-empty label array`);
  }
  return Array.from(values);
}

/** @param {unknown} a @param {unknown} b @returns {number} */
function compare(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** @param {ArrayLike<unknown>} values @returns {unknown[]} */
function uniqueSorted(values) {
  return [...new Set(values)].sort(compare);
}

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

/** @param {number[]} values @returns {number} */
function mean(values) {
  let total = 0;
  for (const value of values) total += value;
  return total / values.length;
}

/** @param {number[]} values @returns {number} */
function populationVariance(values, mu = mean(values)) {
  let total = 0;
  for (const value of values) total += (value - mu) ** 2;
  return total / values.length;
}

/* ---------------------------------------------------------------------------
 * Preprocessing
 * ------------------------------------------------------------------------- */

/** Standardises features to zero mean and unit population variance. */
export class StandardScaler {
  constructor() {
    this.means = [];
    this.stds = [];
    this.fitted = false;
  }

  /** @param {number[][]} X @returns {this} */
  fit(X) {
    const data = matrix(X);
    const width = data[0].length;
    this.means = new Array(width).fill(0);
    this.stds = new Array(width).fill(0);
    for (let j = 0; j < width; j++) {
      const column = data.map((row) => row[j]);
      const mu = mean(column);
      this.means[j] = mu;
      this.stds[j] = sqrt(populationVariance(column, mu)) || 1;
    }
    this.fitted = true;
    return this;
  }

  /** @param {number[][]} X @returns {number[][]} */
  transform(X) {
    if (!this.fitted) throw new Error('StandardScaler.transform: call fit first');
    return matrix(X).map((row) => row.map((value, j) => (value - this.means[j]) / this.stds[j]));
  }

  /** @param {number[][]} X @returns {number[][]} */
  fitTransform(X) {
    return this.fit(X).transform(X);
  }

  /** @param {number[][]} X @returns {number[][]} */
  inverseTransform(X) {
    if (!this.fitted) throw new Error('StandardScaler.inverseTransform: call fit first');
    return matrix(X).map((row) => row.map((value, j) => value * this.stds[j] + this.means[j]));
  }
}

/** Scales features into [0, 1] per column. */
export class MinMaxScaler {
  constructor() {
    this.mins = [];
    this.maxes = [];
    this.fitted = false;
  }

  /** @param {number[][]} X @returns {this} */
  fit(X) {
    const data = matrix(X);
    const width = data[0].length;
    this.mins = new Array(width).fill(Infinity);
    this.maxes = new Array(width).fill(-Infinity);
    for (const row of data) {
      for (let j = 0; j < width; j++) {
        this.mins[j] = mathMin(this.mins[j], row[j]);
        this.maxes[j] = mathMax(this.maxes[j], row[j]);
      }
    }
    this.fitted = true;
    return this;
  }

  /** @param {number[][]} X @returns {number[][]} */
  transform(X) {
    if (!this.fitted) throw new Error('MinMaxScaler.transform: call fit first');
    return matrix(X).map((row) => row.map((value, j) => {
      const span = this.maxes[j] - this.mins[j];
      return span === 0 ? 0 : (value - this.mins[j]) / span;
    }));
  }

  /** @param {number[][]} X @returns {number[][]} */
  fitTransform(X) {
    return this.fit(X).transform(X);
  }

  /** @param {number[][]} X @returns {number[][]} */
  inverseTransform(X) {
    if (!this.fitted) throw new Error('MinMaxScaler.inverseTransform: call fit first');
    return matrix(X).map((row) => row.map((value, j) => (
      value * (this.maxes[j] - this.mins[j]) + this.mins[j]
    )));
  }
}

/**
 * One-hot encode labels.
 * @param {Array<string|number>} values
 * @param {Array<string|number>} [classes]
 * @returns {{data: number[][], classes: Array<string|number>}}
 */
export function oneHotEncode(values, classes) {
  const ys = labels(values);
  const order = classes ? [...classes].sort(compare) : uniqueSorted(ys);
  for (const value of ys) {
    if (order.indexOf(value) === -1) throw new RangeError(`oneHotEncode: unknown class ${String(value)}`);
  }
  return {
    data: ys.map((value) => {
      const row = new Array(order.length).fill(0);
      row[order.indexOf(value)] = 1;
      return row;
    }),
    classes: order,
  };
}

/**
 * @param {number[][]} rows
 * @param {Array<string|number>} classes
 * @returns {Array<string|number>}
 */
export function oneHotDecode(rows, classes) {
  const data = matrix(rows);
  return data.map((row) => {
    let best = 0;
    for (let j = 1; j < row.length; j++) if (row[j] > row[best]) best = j;
    return classes[best];
  });
}

/**
 * Shuffle and split into train/test partitions.
 * @param {number[][]} X
 * @param {Array<string|number>} y
 * @param {{testSize?: number, seed?: number, stratify?: boolean}} [options]
 */
export function trainTestSplit(X, y, options = {}) {
  const data = matrix(X);
  const ys = labels(y);
  if (data.length !== ys.length) throw new RangeError('trainTestSplit: X and y differ in length');
  const testSize = options.testSize == null ? 0.2 : finite(options.testSize, 'testSize');
  if (!(testSize > 0 && testSize < 1)) throw new RangeError('trainTestSplit: testSize must be in (0, 1)');
  const random = mulberry32(options.seed == null ? 1 : options.seed);
  const testIndex = new Set();
  if (options.stratify) {
    const groups = new Map();
    ys.forEach((value, index) => {
      if (!groups.has(value)) groups.set(value, []);
      groups.get(value).push(index);
    });
    for (const indices of groups.values()) {
      for (let i = indices.length - 1; i > 0; i--) {
        const j = floor(random() * (i + 1));
        const tmp = indices[i];
        indices[i] = indices[j];
        indices[j] = tmp;
      }
      const count = mathMax(1, round(indices.length * testSize));
      for (let i = 0; i < count; i++) testIndex.add(indices[i]);
    }
  } else {
    const indices = Array.from({ length: data.length }, (_, i) => i);
    for (let i = indices.length - 1; i > 0; i--) {
      const j = floor(random() * (i + 1));
      const tmp = indices[i];
      indices[i] = indices[j];
      indices[j] = tmp;
    }
    const count = mathMax(1, round(data.length * testSize));
    for (let i = 0; i < count; i++) testIndex.add(indices[i]);
  }
  const train = [];
  const test = [];
  for (let i = 0; i < data.length; i++) {
    if (testIndex.has(i)) test.push(i);
    else train.push(i);
  }
  if (train.length === 0) throw new RangeError('trainTestSplit: testSize removes every training row');
  return {
    X_train: train.map((i) => data[i].slice()),
    y_train: train.map((i) => ys[i]),
    X_test: test.map((i) => data[i].slice()),
    y_test: test.map((i) => ys[i]),
    trainIndex: train,
    testIndex: test,
  };
}

/**
 * K-fold index splits.
 * @param {number} sampleCount
 * @param {{splits?: number, shuffle?: boolean, seed?: number}} [options]
 */
export function kFold(sampleCount, options = {}) {
  if (!Number.isInteger(sampleCount) || sampleCount < 2) {
    throw new RangeError('kFold: expected at least two samples');
  }
  const splits = options.splits == null ? 5 : options.splits;
  if (!Number.isInteger(splits) || splits < 2 || splits > sampleCount) {
    throw new RangeError('kFold: splits must be an integer in [2, sampleCount]');
  }
  const indices = Array.from({ length: sampleCount }, (_, i) => i);
  if (options.shuffle) {
    const random = mulberry32(options.seed == null ? 1 : options.seed);
    for (let i = indices.length - 1; i > 0; i--) {
      const j = floor(random() * (i + 1));
      const tmp = indices[i];
      indices[i] = indices[j];
      indices[j] = tmp;
    }
  }
  const folds = [];
  for (let f = 0; f < splits; f++) {
    const start = floor((f * sampleCount) / splits);
    const end = floor(((f + 1) * sampleCount) / splits);
    const testIndex = indices.slice(start, end);
    const testSet = new Set(testIndex);
    folds.push({ trainIndex: indices.filter((i) => !testSet.has(i)), testIndex });
  }
  return folds;
}

/**
 * Stratified K-fold splits, keeping class proportions per fold.
 * @param {Array<string|number>} y
 * @param {{splits?: number, shuffle?: boolean, seed?: number}} [options]
 */
export function stratifiedKFold(y, options = {}) {
  const ys = labels(y);
  const splits = options.splits == null ? 5 : options.splits;
  if (!Number.isInteger(splits) || splits < 2 || splits > ys.length) {
    throw new RangeError('stratifiedKFold: splits must be an integer in [2, sampleCount]');
  }
  const random = mulberry32(options.seed == null ? 1 : options.seed);
  const groups = new Map();
  ys.forEach((value, index) => {
    if (!groups.has(value)) groups.set(value, []);
    groups.get(value).push(index);
  });
  const assignments = Array.from({ length: splits }, () => []);
  for (const indices of groups.values()) {
    if (options.shuffle !== false) {
      for (let i = indices.length - 1; i > 0; i--) {
        const j = floor(random() * (i + 1));
        const tmp = indices[i];
        indices[i] = indices[j];
        indices[j] = tmp;
      }
    }
    indices.forEach((index, position) => assignments[position % splits].push(index));
  }
  const folds = [];
  for (let f = 0; f < splits; f++) {
    const testIndex = assignments[f].sort((a, b) => a - b);
    const testSet = new Set(testIndex);
    folds.push({
      trainIndex: ys.map((_, i) => i).filter((i) => !testSet.has(i)),
      testIndex,
    });
  }
  return folds;
}

/**
 * Cross-validate a model factory.
 * @param {() => {fit: Function, predict: Function}} modelFactory
 * @param {number[][]} X
 * @param {Array<string|number>} y
 * @param {{folds?: number, seed?: number, shuffle?: boolean,
 *          score?: (actual: unknown[], predicted: unknown[]) => number}} [options]
 */
export function crossValidate(modelFactory, X, y, options = {}) {
  const data = matrix(X);
  const ys = labels(y);
  if (data.length !== ys.length) throw new RangeError('crossValidate: X and y differ in length');
  if (typeof modelFactory !== 'function') throw new TypeError('crossValidate: expected a model factory');
  const folds = kFold(data.length, {
    splits: options.folds == null ? 5 : options.folds,
    shuffle: options.shuffle !== false,
    seed: options.seed == null ? 1 : options.seed,
  });
  const score = options.score || ((actual, predicted) => accuracy(actual, predicted));
  const scores = folds.map((fold) => {
    const model = modelFactory();
    model.fit(fold.trainIndex.map((i) => data[i]), fold.trainIndex.map((i) => ys[i]));
    const predicted = fold.testIndex.map((i) => model.predict(data[i]));
    return score(fold.testIndex.map((i) => ys[i]), predicted);
  });
  const average = mean(scores);
  const variance = populationVariance(scores, average);
  return { scores, mean: average, std: sqrt(variance) };
}

/* ---------------------------------------------------------------------------
 * Distances
 * ------------------------------------------------------------------------- */

/** @param {number[]} a @param {number[]} b @returns {number} */
export function euclidean(a, b) {
  const x = vector(a, 'a');
  const y = vector(b, 'b');
  if (x.length !== y.length) throw new RangeError('euclidean: vectors differ in length');
  let total = 0;
  for (let i = 0; i < x.length; i++) total += (x[i] - y[i]) ** 2;
  return sqrt(total);
}

/** @param {number[]} a @param {number[]} b @returns {number} */
export function manhattan(a, b) {
  const x = vector(a, 'a');
  const y = vector(b, 'b');
  if (x.length !== y.length) throw new RangeError('manhattan: vectors differ in length');
  let total = 0;
  for (let i = 0; i < x.length; i++) total += abs(x[i] - y[i]);
  return total;
}

/** @param {number[]} a @param {number[]} b @returns {number} */
export function chebyshev(a, b) {
  const x = vector(a, 'a');
  const y = vector(b, 'b');
  if (x.length !== y.length) throw new RangeError('chebyshev: vectors differ in length');
  let best = 0;
  for (let i = 0; i < x.length; i++) best = mathMax(best, abs(x[i] - y[i]));
  return best;
}

/** @param {number[]} a @param {number[]} b @param {number} p @returns {number} */
export function minkowski(a, b, p = 2) {
  if (!(p > 0)) throw new RangeError('minkowski: p must be positive');
  const x = vector(a, 'a');
  const y = vector(b, 'b');
  if (x.length !== y.length) throw new RangeError('minkowski: vectors differ in length');
  let total = 0;
  for (let i = 0; i < x.length; i++) total += abs(x[i] - y[i]) ** p;
  return total ** (1 / p);
}

/** Cosine distance, 1 − cosine similarity. */
export function cosineDistance(a, b) {
  const x = vector(a, 'a');
  const y = vector(b, 'b');
  if (x.length !== y.length) throw new RangeError('cosineDistance: vectors differ in length');
  let dot = 0;
  let nx = 0;
  let ny = 0;
  for (let i = 0; i < x.length; i++) {
    dot += x[i] * y[i];
    nx += x[i] * x[i];
    ny += y[i] * y[i];
  }
  if (nx === 0 || ny === 0) throw new RangeError('cosineDistance: zero-length vector');
  return 1 - dot / sqrt(nx * ny);
}

/** @param {number[][]} matrixInput @returns {number[][]} */
function invertMatrix(matrixInput) {
  const n = matrixInput.length;
  const a = matrixInput.map((row, i) => [
    ...row.map((value, j) => finite(value, `matrix[${i}][${j}]`)),
    ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)),
  ]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let row = col + 1; row < n; row++) {
      if (abs(a[row][col]) > abs(a[pivot][col])) pivot = row;
    }
    if (abs(a[pivot][col]) < 1e-12) throw new Error('mahalanobis: covariance matrix is singular');
    if (pivot !== col) {
      const tmp = a[pivot];
      a[pivot] = a[col];
      a[col] = tmp;
    }
    const diagonal = a[col][col];
    for (let j = 0; j < 2 * n; j++) a[col][j] /= diagonal;
    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = a[row][col];
      if (factor === 0) continue;
      for (let j = 0; j < 2 * n; j++) a[row][j] -= factor * a[col][j];
    }
  }
  return a.map((row) => row.slice(n));
}

/**
 * Mahalanobis distance with an explicit covariance matrix.
 * @param {number[]} a
 * @param {number[]} b
 * @param {number[][]} covariance
 */
export function mahalanobis(a, b, covariance) {
  const x = vector(a, 'a');
  const y = vector(b, 'b');
  if (x.length !== y.length) throw new RangeError('mahalanobis: vectors differ in length');
  if (!Array.isArray(covariance) || covariance.length !== x.length) {
    throw new RangeError('mahalanobis: covariance dimensions do not match');
  }
  const inverse = invertMatrix(covariance);
  let total = 0;
  for (let i = 0; i < x.length; i++) {
    for (let j = 0; j < x.length; j++) {
      total += (x[i] - y[i]) * inverse[i][j] * (x[j] - y[j]);
    }
  }
  return sqrt(mathMax(0, total));
}

/* ---------------------------------------------------------------------------
 * Clustering and dimensionality reduction
 * ------------------------------------------------------------------------- */

/**
 * k-means++ seeding.
 * @param {number[][]} X
 * @param {number} k
 * @param {{seed?: number}} [options]
 * @returns {number[][]}
 */
export function kmeansPlusPlus(X, k, options = {}) {
  const data = matrix(X);
  if (!Number.isInteger(k) || k <= 0 || k > data.length) {
    throw new RangeError('kmeansPlusPlus: k must be in [1, sampleCount]');
  }
  const random = mulberry32(options.seed == null ? 1 : options.seed);
  const centers = [data[floor(random() * data.length)].slice()];
  const distances = new Array(data.length).fill(Infinity);
  while (centers.length < k) {
    let total = 0;
    for (let i = 0; i < data.length; i++) {
      const d = euclidean(data[i], centers[centers.length - 1]) ** 2;
      distances[i] = mathMin(distances[i], d);
      total += distances[i];
    }
    if (total === 0) {
      for (let i = 0; i < data.length && centers.length < k; i++) {
        if (!centers.some((center) => euclidean(center, data[i]) === 0)) centers.push(data[i].slice());
      }
      break;
    }
    let target = random() * total;
    let index = 0;
    while (index < data.length - 1 && target > distances[index]) {
      target -= distances[index];
      index++;
    }
    centers.push(data[index].slice());
  }
  return centers;
}

/** Lloyd's k-means with k-means++ initialisation. */
export class KMeans {
  constructor(options = {}) {
    if (!Number.isInteger(options.k) || options.k <= 0) {
      throw new RangeError('KMeans: k must be a positive integer');
    }
    this.k = options.k;
    this.maxIterations = options.maxIterations == null ? 100 : options.maxIterations;
    this.tolerance = options.tolerance == null ? 1e-4 : options.tolerance;
    this.seed = options.seed == null ? 1 : options.seed;
    this.centers = [];
    this.labels = [];
    this.inertia = 0;
    this.iterations = 0;
  }

  /** @param {number[][]} X @returns {this} */
  fit(X) {
    const data = matrix(X);
    if (this.k > data.length) throw new RangeError('KMeans: k exceeds sample count');
    this.centers = kmeansPlusPlus(data, this.k, { seed: this.seed });
    while (this.centers.length < this.k) this.centers.push(this.centers[this.centers.length - 1].slice());
    this.labels = new Array(data.length).fill(0);
    this.iterations = 0;
    for (let iteration = 0; iteration < this.maxIterations; iteration++) {
      this.iterations = iteration + 1;
      let changed = false;
      for (let i = 0; i < data.length; i++) {
        let best = 0;
        let bestDistance = Infinity;
        for (let c = 0; c < this.centers.length; c++) {
          const distance = euclidean(data[i], this.centers[c]);
          if (distance < bestDistance) {
            bestDistance = distance;
            best = c;
          }
        }
        if (this.labels[i] !== best) changed = true;
        this.labels[i] = best;
      }
      const sums = Array.from({ length: this.k }, () => new Array(data[0].length).fill(0));
      const counts = new Array(this.k).fill(0);
      for (let i = 0; i < data.length; i++) {
        const label = this.labels[i];
        counts[label]++;
        for (let j = 0; j < data[i].length; j++) sums[label][j] += data[i][j];
      }
      let shift = 0;
      for (let c = 0; c < this.k; c++) {
        if (counts[c] === 0) {
          let farthest = 0;
          let farthestDistance = -1;
          for (let i = 0; i < data.length; i++) {
            const distance = euclidean(data[i], this.centers[this.labels[i]]);
            if (distance > farthestDistance) {
              farthestDistance = distance;
              farthest = i;
            }
          }
          sums[c] = data[farthest].slice();
          counts[c] = 1;
          this.labels[farthest] = c;
        }
        const next = sums[c].map((value, j) => value / counts[c]);
        shift = mathMax(shift, euclidean(next, this.centers[c]));
        this.centers[c] = next;
      }
      if (!changed || shift <= this.tolerance) break;
    }
    this.inertia = 0;
    for (let i = 0; i < data.length; i++) {
      this.inertia += euclidean(data[i], this.centers[this.labels[i]]) ** 2;
    }
    return this;
  }

  /** @param {number[][]} X @returns {number[]} */
  predict(X) {
    if (this.centers.length === 0) throw new Error('KMeans.predict: call fit first');
    return matrix(X).map((row) => {
      let best = 0;
      let bestDistance = Infinity;
      for (let c = 0; c < this.centers.length; c++) {
        const distance = euclidean(row, this.centers[c]);
        if (distance < bestDistance) {
          bestDistance = distance;
          best = c;
        }
      }
      return best;
    });
  }
}

/**
 * Density-based clustering. Noise points get label −1.
 * @param {number[][]} X
 * @param {{eps?: number, minPoints?: number}} [options]
 */
export function dbscan(X, options = {}) {
  const data = matrix(X);
  const eps = options.eps == null ? 0.5 : finite(options.eps, 'eps');
  const minPoints = options.minPoints == null ? 5 : options.minPoints;
  if (!(eps > 0)) throw new RangeError('dbscan: eps must be positive');
  if (!Number.isInteger(minPoints) || minPoints < 1) {
    throw new RangeError('dbscan: minPoints must be a positive integer');
  }
  const labelsOut = new Array(data.length).fill(-1);
  const visited = new Array(data.length).fill(false);
  const neighbours = (index) => {
    const out = [];
    for (let i = 0; i < data.length; i++) {
      if (euclidean(data[index], data[i]) <= eps) out.push(i);
    }
    return out;
  };
  let cluster = 0;
  for (let i = 0; i < data.length; i++) {
    if (visited[i]) continue;
    visited[i] = true;
    const seeds = neighbours(i);
    if (seeds.length < minPoints) continue;
    labelsOut[i] = cluster;
    const queue = seeds.filter((index) => index !== i);
    for (let head = 0; head < queue.length; head++) {
      const point = queue[head];
      if (!visited[point]) {
        visited[point] = true;
        const more = neighbours(point);
        if (more.length >= minPoints) {
          for (const index of more) if (!queue.includes(index)) queue.push(index);
        }
      }
      if (labelsOut[point] === -1) labelsOut[point] = cluster;
    }
    cluster++;
  }
  return { labels: labelsOut, clusterCount: cluster, noise: labelsOut.filter((label) => label === -1).length };
}

/**
 * Mean silhouette coefficient over all clustered points.
 * @param {number[][]} X
 * @param {number[]} clusterLabels
 * @returns {number}
 */
export function silhouetteScore(X, clusterLabels) {
  const data = matrix(X);
  const ys = labels(clusterLabels, 'labels');
  if (data.length !== ys.length) throw new RangeError('silhouetteScore: X and labels differ in length');
  const groups = new Map();
  ys.forEach((label, index) => {
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(index);
  });
  if (groups.size < 2) throw new RangeError('silhouetteScore: need at least two clusters');
  const scores = [];
  for (let i = 0; i < data.length; i++) {
    const own = groups.get(ys[i]);
    if (own.length === 1) {
      scores.push(0);
      continue;
    }
    let a = 0;
    for (const j of own) if (j !== i) a += euclidean(data[i], data[j]);
    a /= own.length - 1;
    let b = Infinity;
    for (const [label, members] of groups) {
      if (label === ys[i]) continue;
      let distance = 0;
      for (const j of members) distance += euclidean(data[i], data[j]);
      b = mathMin(b, distance / members.length);
    }
    const denominator = mathMax(a, b);
    scores.push(denominator === 0 ? 0 : (b - a) / denominator);
  }
  return mean(scores);
}

/**
 * Agglomerative clustering with a linkage criterion.
 * @param {number[][]} X
 * @param {{k?: number, linkage?: 'single'|'complete'|'average'}} [options]
 */
export function agglomerativeClustering(X, options = {}) {
  const data = matrix(X);
  const k = options.k == null ? 2 : options.k;
  if (!Number.isInteger(k) || k < 1 || k > data.length) {
    throw new RangeError('agglomerativeClustering: k must be in [1, sampleCount]');
  }
  const linkage = options.linkage == null ? 'average' : String(options.linkage);
  if (!['single', 'complete', 'average'].includes(linkage)) {
    throw new RangeError("agglomerativeClustering: linkage must be 'single', 'complete' or 'average'");
  }
  const clusters = data.map((_, i) => [i]);
  const merges = [];
  const distanceBetween = (a, b) => {
    let best = Infinity;
    let worst = -Infinity;
    let total = 0;
    for (const i of a) {
      for (const j of b) {
        const distance = euclidean(data[i], data[j]);
        if (distance < best) best = distance;
        if (distance > worst) worst = distance;
        total += distance;
      }
    }
    if (linkage === 'single') return best;
    if (linkage === 'complete') return worst;
    return total / (a.length * b.length);
  };
  while (clusters.length > k) {
    let bestA = 0;
    let bestB = 1;
    let bestDistance = Infinity;
    for (let a = 0; a < clusters.length; a++) {
      for (let b = a + 1; b < clusters.length; b++) {
        const distance = distanceBetween(clusters[a], clusters[b]);
        if (distance < bestDistance) {
          bestDistance = distance;
          bestA = a;
          bestB = b;
        }
      }
    }
    const merged = clusters[bestA].concat(clusters[bestB]);
    merges.push({ left: clusters[bestA], right: clusters[bestB], distance: bestDistance, size: merged.length });
    clusters.splice(bestB, 1);
    clusters.splice(bestA, 1, merged);
  }
  const labelsOut = new Array(data.length).fill(0);
  clusters.forEach((members, group) => {
    for (const index of members) labelsOut[index] = group;
  });
  return { labels: labelsOut, merges, k };
}

/**
 * Principal component analysis via a Jacobi symmetric eigensolver.
 */
export class PCA {
  /** @param {{whiten?: boolean}} [options] */
  constructor(options = {}) {
    this.whiten = Boolean(options.whiten);
    this.means = [];
    this.components = [];
    this.eigenvalues = [];
    this.explainedVariance = [];
  }

  /** @param {number[][]} X @returns {this} */
  fit(X) {
    const data = matrix(X);
    if (data.length < 2) throw new RangeError('PCA: expected at least two samples');
    const width = data[0].length;
    this.means = new Array(width).fill(0);
    for (const row of data) for (let j = 0; j < width; j++) this.means[j] += row[j];
    for (let j = 0; j < width; j++) this.means[j] /= data.length;
    const covariance = Array.from({ length: width }, () => new Array(width).fill(0));
    for (const row of data) {
      for (let i = 0; i < width; i++) {
        for (let j = 0; j < width; j++) {
          covariance[i][j] += (row[i] - this.means[i]) * (row[j] - this.means[j]);
        }
      }
    }
    for (let i = 0; i < width; i++) {
      for (let j = 0; j < width; j++) covariance[i][j] /= data.length - 1;
    }
    const solved = jacobiEigen(covariance);
    const order = solved.values.map((_, i) => i).sort((a, b) => solved.values[b] - solved.values[a]);
    const total = solved.values.reduce((a, b) => a + mathMax(0, b), 0);
    this.eigenvalues = order.map((i) => solved.values[i]);
    this.explainedVariance = this.eigenvalues.map((value) => (total === 0 ? 0 : value / total));
    this.components = order.map((column) => solved.vectors.map((row) => row[column]));
    return this;
  }

  /** @param {number[][]} X @returns {number[][]} */
  transform(X) {
    if (this.components.length === 0) throw new Error('PCA.transform: call fit first');
    return matrix(X).map((row) => this.components.map((component) => {
      let score = 0;
      for (let j = 0; j < row.length; j++) score += (row[j] - this.means[j]) * component[j];
      if (this.whiten) {
        const index = this.components.indexOf(component);
        const scale = sqrt(mathMax(this.eigenvalues[index], 1e-12));
        score /= scale;
      }
      return score;
    }));
  }

  /** @param {number[][]} scores @param {number} [count] @returns {number[][]} */
  inverseTransform(scores, count) {
    if (this.components.length === 0) throw new Error('PCA.inverseTransform: call fit first');
    const data = matrix(scores);
    const used = count == null ? this.components.length : count;
    if (!Number.isInteger(used) || used < 1 || used > this.components.length) {
      throw new RangeError('PCA.inverseTransform: count out of range');
    }
    return data.map((row) => {
      const out = this.means.slice();
      for (let c = 0; c < used; c++) {
        const scale = this.whiten ? sqrt(mathMax(this.eigenvalues[c], 1e-12)) : 1;
        const score = row[c] * scale;
        for (let j = 0; j < out.length; j++) out[j] += score * this.components[c][j];
      }
      return out;
    });
  }
}

/** @param {number[][]} input @returns {{values: number[], vectors: number[][]}} */
function jacobiEigen(input) {
  const n = input.length;
  const a = input.map((row) => row.slice());
  const vectors = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)));
  for (let sweep = 0; sweep < 100; sweep++) {
    let off = 0;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) off += a[p][q] * a[p][q];
    if (off < 1e-20) break;
    for (let p = 0; p < n; p++) {
      for (let q = p + 1; q < n; q++) {
        if (abs(a[p][q]) < 1e-15) continue;
        const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
        const t = sign(theta || 1) / (abs(theta) + sqrt(theta * theta + 1));
        const c = 1 / sqrt(t * t + 1);
        const s = t * c;
        for (let k = 0; k < n; k++) {
          const akp = a[k][p];
          const akq = a[k][q];
          a[k][p] = c * akp - s * akq;
          a[k][q] = s * akp + c * akq;
        }
        for (let k = 0; k < n; k++) {
          const apk = a[p][k];
          const aqk = a[q][k];
          a[p][k] = c * apk - s * aqk;
          a[q][k] = s * apk + c * aqk;
        }
        for (let k = 0; k < n; k++) {
          const vkp = vectors[k][p];
          const vkq = vectors[k][q];
          vectors[k][p] = c * vkp - s * vkq;
          vectors[k][q] = s * vkp + c * vkq;
        }
      }
    }
  }
  return { values: a.map((row, i) => row[i]), vectors };
}

/* ---------------------------------------------------------------------------
 * k-nearest neighbours
 * ------------------------------------------------------------------------- */

/** k-nearest-neighbour classifier or regressor. */
export class KNN {
  constructor(options = {}) {
    this.k = options.k == null ? 3 : options.k;
    if (!Number.isInteger(this.k) || this.k <= 0) throw new RangeError('KNN: k must be a positive integer');
    this.weights = options.weights == null ? 'uniform' : options.weights;
    if (!['uniform', 'distance'].includes(this.weights)) {
      throw new RangeError("KNN: weights must be 'uniform' or 'distance'");
    }
    this.regression = Boolean(options.regression);
    this.distance = options.distance == null ? euclidean : options.distance;
    if (typeof this.distance !== 'function') throw new TypeError('KNN: distance must be a function');
    this.X = [];
    this.y = [];
    this.classes = [];
  }

  /** @param {number[][]} X @param {Array<string|number>} y @returns {this} */
  fit(X, y) {
    this.X = matrix(X);
    this.y = labels(y);
    if (this.X.length !== this.y.length) throw new RangeError('KNN.fit: X and y differ in length');
    if (this.k > this.X.length) throw new RangeError('KNN.fit: k exceeds sample count');
    this.classes = this.regression ? [] : uniqueSorted(this.y);
    return this;
  }

  /** @param {number[]} row @returns {Array<string|number>} */
  neighbours(row) {
    if (this.X.length === 0) throw new Error('KNN: call fit first');
    const query = vector(row, 'row');
    if (query.length !== this.X[0].length) throw new RangeError('KNN: feature count mismatch');
    return this.X.map((sample, index) => ({
      index,
      distance: this.distance(query, sample),
      label: this.y[index],
    })).sort((a, b) => a.distance - b.distance).slice(0, this.k);
  }

  /** @param {number[]} row @returns {string|number} */
  predict(row) {
    const nearest = this.neighbours(row);
    if (this.regression) {
      if (this.weights === 'uniform') return mean(nearest.map((item) => item.label));
      let total = 0;
      let weight = 0;
      for (const item of nearest) {
        const w = 1 / (item.distance + 1e-12);
        total += w * item.label;
        weight += w;
      }
      return total / weight;
    }
    const votes = new Map();
    for (const item of nearest) {
      const weight = this.weights === 'distance' ? 1 / (item.distance + 1e-12) : 1;
      votes.set(item.label, (votes.get(item.label) || 0) + weight);
    }
    let best = null;
    let bestVotes = -Infinity;
    for (const [label, count] of votes) {
      if (count > bestVotes || (count === bestVotes && compare(label, best) < 0)) {
        best = label;
        bestVotes = count;
      }
    }
    return best;
  }

  /** @param {number[]} row @returns {Map<string|number, number>} */
  predictProba(row) {
    if (this.regression) throw new Error('KNN.predictProba: not available for regression');
    const nearest = this.neighbours(row);
    const votes = new Map(this.classes.map((label) => [label, 0]));
    let total = 0;
    for (const item of nearest) {
      const weight = this.weights === 'distance' ? 1 / (item.distance + 1e-12) : 1;
      votes.set(item.label, votes.get(item.label) + weight);
      total += weight;
    }
    for (const label of this.classes) votes.set(label, votes.get(label) / total);
    return votes;
  }
}

/* ---------------------------------------------------------------------------
 * Naive Bayes
 * ------------------------------------------------------------------------- */

/** Gaussian naive Bayes. */
export class GaussianNaiveBayes {
  constructor(options = {}) {
    this.smoothing = options.smoothing == null ? 1e-9 : options.smoothing;
    this.classes = [];
    this.means = [];
    this.variances = [];
    this.priors = [];
  }

  /** @param {number[][]} X @param {Array<string|number>} y @returns {this} */
  fit(X, y) {
    const data = matrix(X);
    const ys = labels(y);
    if (data.length !== ys.length) throw new RangeError('GaussianNaiveBayes: X and y differ in length');
    this.classes = uniqueSorted(ys);
    const width = data[0].length;
    this.means = [];
    this.variances = [];
    this.priors = [];
    for (const label of this.classes) {
      const rows = data.filter((_, i) => ys[i] === label);
      this.priors.push(rows.length / data.length);
      const classMeans = new Array(width).fill(0);
      for (const row of rows) for (let j = 0; j < width; j++) classMeans[j] += row[j];
      for (let j = 0; j < width; j++) classMeans[j] /= rows.length;
      const classVariances = new Array(width).fill(0);
      for (const row of rows) {
        for (let j = 0; j < width; j++) classVariances[j] += (row[j] - classMeans[j]) ** 2;
      }
      for (let j = 0; j < width; j++) {
        classVariances[j] = mathMax(classVariances[j] / rows.length, this.smoothing);
      }
      this.means.push(classMeans);
      this.variances.push(classVariances);
    }
    return this;
  }

  /** @param {number[]} row @returns {number[]} */
  logProbabilities(row) {
    if (this.classes.length === 0) throw new Error('GaussianNaiveBayes: call fit first');
    const query = vector(row, 'row');
    if (query.length !== this.means[0].length) throw new RangeError('GaussianNaiveBayes: feature count mismatch');
    return this.classes.map((_, c) => {
      let logp = log(this.priors[c]);
      for (let j = 0; j < query.length; j++) {
        const variance = this.variances[c][j];
        logp += -0.5 * log(2 * PI * variance)
          - ((query[j] - this.means[c][j]) ** 2) / (2 * variance);
      }
      return logp;
    });
  }

  /** @param {number[]} row @returns {string|number} */
  predict(row) {
    return this.classes[argmax(this.logProbabilities(row))];
  }

  /** @param {number[]} row @returns {Map<string|number, number>} */
  predictProba(row) {
    return probabilities(this.classes, this.logProbabilities(row));
  }
}

/** Multinomial naive Bayes over non-negative count features. */
export class MultinomialNaiveBayes {
  constructor(options = {}) {
    this.alpha = options.alpha == null ? 1 : options.alpha;
    if (!(this.alpha > 0)) throw new RangeError('MultinomialNaiveBayes: alpha must be positive');
    this.classes = [];
    this.logPriors = [];
    this.logFeatureProb = [];
  }

  /** @param {number[][]} X @param {Array<string|number>} y @returns {this} */
  fit(X, y) {
    const data = matrix(X);
    const ys = labels(y);
    if (data.length !== ys.length) throw new RangeError('MultinomialNaiveBayes: X and y differ in length');
    for (const row of data) {
      if (row.some((value) => value < 0)) {
        throw new RangeError('MultinomialNaiveBayes: counts must be non-negative');
      }
    }
    this.classes = uniqueSorted(ys);
    const width = data[0].length;
    this.logPriors = [];
    this.logFeatureProb = [];
    for (const label of this.classes) {
      const rows = data.filter((_, i) => ys[i] === label);
      this.logPriors.push(log(rows.length / data.length));
      const counts = new Array(width).fill(this.alpha);
      let total = this.alpha * width;
      for (const row of rows) {
        for (let j = 0; j < width; j++) {
          counts[j] += row[j];
          total += row[j];
        }
      }
      this.logFeatureProb.push(counts.map((count) => log(count / total)));
    }
    return this;
  }

  /** @param {number[]} row @returns {number[]} */
  logProbabilities(row) {
    if (this.classes.length === 0) throw new Error('MultinomialNaiveBayes: call fit first');
    const query = vector(row, 'row');
    if (query.length !== this.logFeatureProb[0].length) {
      throw new RangeError('MultinomialNaiveBayes: feature count mismatch');
    }
    return this.classes.map((_, c) => {
      let logp = this.logPriors[c];
      for (let j = 0; j < query.length; j++) logp += query[j] * this.logFeatureProb[c][j];
      return logp;
    });
  }

  /** @param {number[]} row @returns {string|number} */
  predict(row) {
    return this.classes[argmax(this.logProbabilities(row))];
  }

  /** @param {number[]} row @returns {Map<string|number, number>} */
  predictProba(row) {
    return probabilities(this.classes, this.logProbabilities(row));
  }
}

/** Bernoulli naive Bayes over binary features (values > 0 are treated as 1). */
export class BernoulliNaiveBayes {
  constructor(options = {}) {
    this.alpha = options.alpha == null ? 1 : options.alpha;
    if (!(this.alpha > 0)) throw new RangeError('BernoulliNaiveBayes: alpha must be positive');
    this.classes = [];
    this.logPriors = [];
    this.logProb = [];
  }

  /** @param {number[][]} X @param {Array<string|number>} y @returns {this} */
  fit(X, y) {
    const data = matrix(X);
    const ys = labels(y);
    if (data.length !== ys.length) throw new RangeError('BernoulliNaiveBayes: X and y differ in length');
    this.classes = uniqueSorted(ys);
    const width = data[0].length;
    this.logPriors = [];
    this.logProb = [];
    for (const label of this.classes) {
      const rows = data.filter((_, i) => ys[i] === label);
      this.logPriors.push(log(rows.length / data.length));
      const counts = new Array(width).fill(0);
      for (const row of rows) {
        for (let j = 0; j < width; j++) if (row[j] > 0) counts[j]++;
      }
      this.logProb.push(counts.map((count) => log((count + this.alpha) / (rows.length + 2 * this.alpha))));
    }
    return this;
  }

  /** @param {number[]} row @returns {number[]} */
  logProbabilities(row) {
    if (this.classes.length === 0) throw new Error('BernoulliNaiveBayes: call fit first');
    const query = vector(row, 'row');
    if (query.length !== this.logProb[0].length) {
      throw new RangeError('BernoulliNaiveBayes: feature count mismatch');
    }
    return this.classes.map((_, c) => {
      let logp = this.logPriors[c];
      for (let j = 0; j < query.length; j++) {
        logp += query[j] > 0
          ? this.logProb[c][j]
          : log(1 - exp(this.logProb[c][j]));
      }
      return logp;
    });
  }

  /** @param {number[]} row @returns {string|number} */
  predict(row) {
    return this.classes[argmax(this.logProbabilities(row))];
  }
}

/** @param {number[]} values @returns {number} */
function argmax(values) {
  let best = 0;
  for (let i = 1; i < values.length; i++) if (values[i] > values[best]) best = i;
  return best;
}

/** @param {Array<string|number>} classes @param {number[]} logits @returns {Map<string|number, number>} */
function probabilities(classes, logits) {
  const max = mathMax(...logits);
  const exps = logits.map((value) => exp(value - max));
  const total = exps.reduce((a, b) => a + b, 0);
  return new Map(classes.map((label, i) => [label, exps[i] / total]));
}

/* ---------------------------------------------------------------------------
 * Decision trees, forests and boosting
 * ------------------------------------------------------------------------- */

/** CART decision tree classifier/regressor. */
export class DecisionTree {
  constructor(options = {}) {
    this.criterion = options.criterion == null
      ? (options.regression ? 'mse' : 'gini')
      : options.criterion;
    if (!['gini', 'entropy', 'mse'].includes(this.criterion)) {
      throw new RangeError("DecisionTree: criterion must be 'gini', 'entropy' or 'mse'");
    }
    this.regression = this.criterion === 'mse';
    this.maxDepth = options.maxDepth == null ? Infinity : options.maxDepth;
    this.minSamplesSplit = options.minSamplesSplit == null ? 2 : options.minSamplesSplit;
    this.minSamplesLeaf = options.minSamplesLeaf == null ? 1 : options.minSamplesLeaf;
    this.maxFeatures = options.maxFeatures == null ? null : options.maxFeatures;
    this.seed = options.seed == null ? 1 : options.seed;
    this.root = null;
    this.classes = [];
    this.featureImportance = [];
  }

  /** @param {number[][]} X @param {Array<string|number>} y @returns {this} */
  fit(X, y) {
    const data = matrix(X);
    const ys = labels(y);
    if (data.length !== ys.length) throw new RangeError('DecisionTree: X and y differ in length');
    if (!(this.maxDepth >= 0)) throw new RangeError('DecisionTree: maxDepth must be non-negative');
    if (!(this.minSamplesSplit >= 2)) throw new RangeError('DecisionTree: minSamplesSplit must be at least 2');
    if (!(this.minSamplesLeaf >= 1)) throw new RangeError('DecisionTree: minSamplesLeaf must be at least 1');
    if (this.maxFeatures != null && (!Number.isInteger(this.maxFeatures) || this.maxFeatures < 1)) {
      throw new RangeError('DecisionTree: maxFeatures must be a positive integer count');
    }
    this.classes = this.regression ? [] : uniqueSorted(ys);
    this.featureImportance = new Array(data[0].length).fill(0);
    const random = mulberry32(this.seed);
    const build = (indices, depth) => {
      const nodeLabels = indices.map((i) => ys[i]);
      const value = this.regression ? mean(nodeLabels) : majority(nodeLabels);
      if (
        depth >= this.maxDepth
        || indices.length < this.minSamplesSplit
        || this.regression && populationVariance(nodeLabels) === 0
        || !this.regression && uniqueSorted(nodeLabels).length === 1
      ) {
        return { leaf: true, value, count: indices.length };
      }
      let features = Array.from({ length: data[0].length }, (_, i) => i);
      if (this.maxFeatures != null && this.maxFeatures < features.length) {
        for (let i = features.length - 1; i > 0; i--) {
          const j = floor(random() * (i + 1));
          const tmp = features[i];
          features[i] = features[j];
          features[j] = tmp;
        }
        features = features.slice(0, this.maxFeatures);
      }
      const parentImpurity = this.impurity(nodeLabels, indices);
      let best = null;
      for (const feature of features) {
        const sorted = [...new Set(indices.map((i) => data[i][feature]))].sort((a, b) => a - b);
        for (let s = 0; s < sorted.length - 1; s++) {
          const threshold = (sorted[s] + sorted[s + 1]) / 2;
          const left = [];
          const right = [];
          for (const index of indices) {
            if (data[index][feature] <= threshold) left.push(index);
            else right.push(index);
          }
          if (left.length < this.minSamplesLeaf || right.length < this.minSamplesLeaf) continue;
          const weighted = (left.length / indices.length) * this.impurity(left.map((i) => ys[i]), left)
            + (right.length / indices.length) * this.impurity(right.map((i) => ys[i]), right);
          const gain = parentImpurity - weighted;
          if (!best || gain > best.gain) {
            best = { feature, threshold, left, right, gain, weighted };
          }
        }
      }
      if (!best || (this.regression ? best.gain <= 1e-12 : best.gain < 0)) {
        return { leaf: true, value, count: indices.length };
      }
      this.featureImportance[best.feature] += best.gain * indices.length;
      return {
        leaf: false,
        feature: best.feature,
        threshold: best.threshold,
        value,
        count: indices.length,
        left: build(best.left, depth + 1),
        right: build(best.right, depth + 1),
      };
    };
    this.root = build(Array.from({ length: data.length }, (_, i) => i), 0);
    const total = this.featureImportance.reduce((a, b) => a + b, 0) || 1;
    this.featureImportance = this.featureImportance.map((value) => value / total);
    return this;
  }

  /** @param {Array<string|number>} nodeLabels @param {number[]} indices @returns {number} */
  impurity(nodeLabels, indices) {
    if (this.regression) return populationVariance(nodeLabels);
    if (this.criterion === 'gini') {
      const counts = new Map();
      for (const label of nodeLabels) counts.set(label, (counts.get(label) || 0) + 1);
      let total = 0;
      for (const count of counts.values()) {
        const p = count / indices.length;
        total += p * (1 - p);
      }
      return total;
    }
    const counts = new Map();
    for (const label of nodeLabels) counts.set(label, (counts.get(label) || 0) + 1);
    let total = 0;
    for (const count of counts.values()) {
      const p = count / indices.length;
      if (p > 0) total -= p * log2(p);
    }
    return total;
  }

  /** @param {number[]} row @returns {string|number} */
  predict(row) {
    if (!this.root) throw new Error('DecisionTree.predict: call fit first');
    const query = vector(row, 'row');
    let node = this.root;
    while (!node.leaf) {
      node = query[node.feature] <= node.threshold ? node.left : node.right;
    }
    return node.value;
  }

  /** @returns {string} */
  treeToText() {
    if (!this.root) throw new Error('DecisionTree.treeToText: call fit first');
    const lines = [];
    const walk = (node, depth) => {
      const pad = '  '.repeat(depth);
      if (node.leaf) {
        lines.push(`${pad}=> ${String(node.value)} (n=${node.count})`);
        return;
      }
      lines.push(`${pad}x${node.feature} <= ${node.threshold}`);
      walk(node.left, depth + 1);
      walk(node.right, depth + 1);
    };
    walk(this.root, 0);
    return lines.join('\n');
  }
}

/** @param {Array<string|number>} values @returns {string|number} */
function majority(values) {
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) || 0) + 1);
  let best = values[0];
  let bestCount = -1;
  for (const [value, count] of counts) {
    if (count > bestCount || (count === bestCount && compare(value, best) < 0)) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}

/** Bootstrap-aggregated decision trees. */
export class RandomForest {
  constructor(options = {}) {
    this.nEstimators = options.nEstimators == null ? 50 : options.nEstimators;
    if (!Number.isInteger(this.nEstimators) || this.nEstimators < 1) {
      throw new RangeError('RandomForest: nEstimators must be a positive integer');
    }
    this.maxDepth = options.maxDepth == null ? Infinity : options.maxDepth;
    this.minSamplesSplit = options.minSamplesSplit == null ? 2 : options.minSamplesSplit;
    this.minSamplesLeaf = options.minSamplesLeaf == null ? 1 : options.minSamplesLeaf;
    this.maxFeatures = options.maxFeatures == null ? 'sqrt' : options.maxFeatures;
    this.regression = Boolean(options.regression);
    this.criterion = options.criterion;
    this.seed = options.seed == null ? 1 : options.seed;
    this.trees = [];
    this.classes = [];
    this.oobPredictions = [];
    this.oobScore = NaN;
  }

  /** @param {number[][]} X @param {Array<string|number>} y @returns {this} */
  fit(X, y) {
    const data = matrix(X);
    const ys = labels(y);
    if (data.length !== ys.length) throw new RangeError('RandomForest: X and y differ in length');
    const width = data[0].length;
    let featureCount;
    if (this.maxFeatures === 'sqrt') featureCount = mathMax(1, floor(sqrt(width)));
    else if (this.maxFeatures === 'log2') featureCount = mathMax(1, floor(log2(width)));
    else if (Number.isInteger(this.maxFeatures) && this.maxFeatures > 0) featureCount = this.maxFeatures;
    else throw new RangeError("RandomForest: maxFeatures must be 'sqrt', 'log2' or a positive integer");
    this.classes = this.regression ? [] : uniqueSorted(ys);
    this.trees = [];
    const random = mulberry32(this.seed);
    const oob = this.regression
      ? new Array(data.length).fill(0)
      : new Array(data.length).fill(null);
    const oobCounts = new Array(data.length).fill(0);
    for (let t = 0; t < this.nEstimators; t++) {
      const bootstrap = new Array(data.length);
      const inBag = new Array(data.length).fill(false);
      for (let i = 0; i < data.length; i++) {
        const index = floor(random() * data.length);
        bootstrap[i] = index;
        inBag[index] = true;
      }
      const tree = new DecisionTree({
        regression: this.regression,
        criterion: this.criterion,
        maxDepth: this.maxDepth,
        minSamplesSplit: this.minSamplesSplit,
        minSamplesLeaf: this.minSamplesLeaf,
        maxFeatures: featureCount,
        seed: (random() * 4294967296) >>> 0,
      });
      tree.fit(bootstrap.map((i) => data[i]), bootstrap.map((i) => ys[i]));
      this.trees.push(tree);
      for (let i = 0; i < data.length; i++) {
        if (inBag[i]) continue;
        const prediction = tree.predict(data[i]);
        if (this.regression) {
          oob[i] += prediction;
        } else {
          if (!oob[i]) oob[i] = new Map();
          oob[i].set(prediction, (oob[i].get(prediction) || 0) + 1);
        }
        oobCounts[i]++;
      }
    }
    this.oobPredictions = oob.map((value, i) => {
      if (oobCounts[i] === 0) return NaN;
      if (this.regression) return value / oobCounts[i];
      return majority([...value.keys()].flatMap((label) => new Array(value.get(label)).fill(label)));
    });
    const covered = this.oobPredictions.map((value, i) => ({ value, i })).filter(({ value }) => !Number.isNaN(value));
    if (covered.length > 0) {
      this.oobScore = this.regression
        ? r2(covered.map(({ i }) => ys[i]), covered.map(({ value }) => value))
        : covered.filter(({ i, value }) => value === ys[i]).length / covered.length;
    }
    return this;
  }

  /** @param {number[]} row @returns {string|number} */
  predict(row) {
    if (this.trees.length === 0) throw new Error('RandomForest.predict: call fit first');
    const predictions = this.trees.map((tree) => tree.predict(row));
    if (this.regression) return mean(predictions);
    return majority(predictions);
  }
}

/** Gradient-boosted regression trees with squared loss. */
export class GradientBoosting {
  constructor(options = {}) {
    this.nEstimators = options.nEstimators == null ? 50 : options.nEstimators;
    if (!Number.isInteger(this.nEstimators) || this.nEstimators < 1) {
      throw new RangeError('GradientBoosting: nEstimators must be a positive integer');
    }
    this.learningRate = options.learningRate == null ? 0.1 : options.learningRate;
    if (!(this.learningRate > 0)) throw new RangeError('GradientBoosting: learningRate must be positive');
    this.maxDepth = options.maxDepth == null ? 3 : options.maxDepth;
    this.minSamplesLeaf = options.minSamplesLeaf == null ? 1 : options.minSamplesLeaf;
    this.seed = options.seed == null ? 1 : options.seed;
    this.trees = [];
    this.base = 0;
  }

  /** @param {number[][]} X @param {number[]} y @returns {this} */
  fit(X, y) {
    const data = matrix(X);
    const ys = vector(y);
    if (data.length !== ys.length) throw new RangeError('GradientBoosting: X and y differ in length');
    this.base = mean(ys);
    let prediction = new Array(data.length).fill(this.base);
    this.trees = [];
    for (let t = 0; t < this.nEstimators; t++) {
      const residual = ys.map((value, i) => value - prediction[i]);
      const tree = new DecisionTree({
        regression: true,
        maxDepth: this.maxDepth,
        minSamplesLeaf: this.minSamplesLeaf,
        maxFeatures: null,
        seed: this.seed + t,
      });
      tree.fit(data, residual);
      this.trees.push(tree);
      prediction = prediction.map((value, i) => value + this.learningRate * tree.predict(data[i]));
    }
    return this;
  }

  /** @param {number[]} row @returns {number} */
  predict(row) {
    if (this.trees.length === 0) throw new Error('GradientBoosting.predict: call fit first');
    let value = this.base;
    for (const tree of this.trees) value += this.learningRate * tree.predict(row);
    return value;
  }
}

/* ---------------------------------------------------------------------------
 * Linear models
 * ------------------------------------------------------------------------- */

/** Binary perceptron. */
export class Perceptron {
  constructor(options = {}) {
    this.learningRate = options.learningRate == null ? 0.1 : options.learningRate;
    if (!(this.learningRate > 0)) throw new RangeError('Perceptron: learningRate must be positive');
    this.epochs = options.epochs == null ? 100 : options.epochs;
    this.seed = options.seed == null ? 1 : options.seed;
    this.weights = [];
    this.bias = 0;
    this.classes = [];
  }

  /** @param {number[][]} X @param {Array<string|number>} y @returns {this} */
  fit(X, y) {
    const data = matrix(X);
    const ys = labels(y);
    if (data.length !== ys.length) throw new RangeError('Perceptron: X and y differ in length');
    this.classes = uniqueSorted(ys);
    if (this.classes.length !== 2) throw new RangeError('Perceptron: expected exactly two classes');
    const signs = ys.map((value) => (value === this.classes[1] ? 1 : -1));
    this.weights = new Array(data[0].length).fill(0);
    this.bias = 0;
    const random = mulberry32(this.seed);
    const order = data.map((_, i) => i);
    for (let epoch = 0; epoch < this.epochs; epoch++) {
      for (let i = order.length - 1; i > 0; i--) {
        const j = floor(random() * (i + 1));
        const tmp = order[i];
        order[i] = order[j];
        order[j] = tmp;
      }
      let errors = 0;
      for (const index of order) {
        let score = this.bias;
        for (let j = 0; j < this.weights.length; j++) score += this.weights[j] * data[index][j];
        if (sign(score || 0) !== signs[index]) {
          this.bias += this.learningRate * signs[index];
          for (let j = 0; j < this.weights.length; j++) {
            this.weights[j] += this.learningRate * signs[index] * data[index][j];
          }
          errors++;
        }
      }
      if (errors === 0) break;
    }
    return this;
  }

  /** @param {number[]} row @returns {string|number} */
  predict(row) {
    if (this.classes.length === 0) throw new Error('Perceptron.predict: call fit first');
    const query = vector(row, 'row');
    let score = this.bias;
    for (let j = 0; j < this.weights.length; j++) score += this.weights[j] * query[j];
    return score >= 0 ? this.classes[1] : this.classes[0];
  }
}

/** Linear or RBF-kernel SVM trained with Pegasos. */
export class SVM {
  constructor(options = {}) {
    this.lambda = options.lambda == null ? 1e-3 : options.lambda;
    if (!(this.lambda > 0)) throw new RangeError('SVM: lambda must be positive');
    this.epochs = options.epochs == null ? 50 : options.epochs;
    if (!Number.isInteger(this.epochs) || this.epochs < 1) {
      throw new RangeError('SVM: epochs must be a positive integer');
    }
    this.kernel = options.kernel == null ? 'linear' : options.kernel;
    if (!['linear', 'rbf'].includes(this.kernel)) {
      throw new RangeError("SVM: kernel must be 'linear' or 'rbf'");
    }
    this.gamma = options.gamma == null ? 1 : options.gamma;
    if (!(this.gamma > 0)) throw new RangeError('SVM: gamma must be positive');
    this.seed = options.seed == null ? 1 : options.seed;
    this.X = [];
    this.y = [];
    this.alpha = [];
    this.classes = [];
  }

  /** @param {number[][]} X @param {Array<string|number>} y @returns {this} */
  fit(X, y) {
    this.X = matrix(X).map((row) => [...row, 1]);
    const ys = labels(y);
    if (this.X.length !== ys.length) throw new RangeError('SVM: X and y differ in length');
    this.classes = uniqueSorted(ys);
    if (this.classes.length !== 2) throw new RangeError('SVM: expected exactly two classes');
    this.y = ys.map((value) => (value === this.classes[1] ? 1 : -1));
    this.alpha = new Array(this.X.length).fill(0);
    const random = mulberry32(this.seed);
    let t = 0;
    const iterations = this.epochs * this.X.length;
    for (let step = 0; step < iterations; step++) {
      const index = floor(random() * this.X.length);
      t++;
      const scale = 1 / (this.lambda * t);
      let decision = 0;
      for (let j = 0; j < this.X.length; j++) {
        if (this.alpha[j] === 0) continue;
        decision += this.alpha[j] * this.y[j] * this.kernelValue(this.X[j], this.X[index]);
      }
      decision *= scale;
      this.alpha[index] += 1;
      if (this.y[index] * decision < 1) {
        // implicit update via the incremented alpha
      } else {
        this.alpha[index] -= 1;
      }
    }
    this.tFinal = mathMax(1, t);
    return this;
  }

  /** @param {number[]} a @param {number[]} b @returns {number} */
  kernelValue(a, b) {
    if (this.kernel === 'linear') {
      let total = 0;
      for (let i = 0; i < a.length; i++) total += a[i] * b[i];
      return total;
    }
    let squared = 0;
    for (let i = 0; i < a.length; i++) squared += (a[i] - b[i]) ** 2;
    return exp(-this.gamma * squared);
  }

  /** @param {number[]} row @returns {string|number} */
  predict(row) {
    if (this.classes.length === 0) throw new Error('SVM.predict: call fit first');
    const query = vector(row, 'row');
    if (query.length !== this.X[0].length - 1) throw new RangeError('SVM: feature count mismatch');
    query.push(1);
    let decision = 0;
    for (let j = 0; j < this.X.length; j++) {
      if (this.alpha[j] === 0) continue;
      decision += this.alpha[j] * this.y[j] * this.kernelValue(this.X[j], query);
    }
    return decision >= 0 ? this.classes[1] : this.classes[0];
  }
}

/* ---------------------------------------------------------------------------
 * Metrics
 * ------------------------------------------------------------------------- */

/** @param {Array<unknown>} actual @param {Array<unknown>} predicted @returns {number} */
export function accuracy(actual, predicted) {
  const a = labels(actual, 'actual');
  const p = labels(predicted, 'predicted');
  if (a.length !== p.length) throw new RangeError('accuracy: series differ in length');
  let correct = 0;
  for (let i = 0; i < a.length; i++) if (a[i] === p[i]) correct++;
  return correct / a.length;
}

/**
 * @param {Array<string|number>} actual
 * @param {Array<string|number>} predicted
 * @param {{labels?: Array<string|number>}} [options]
 */
export function confusionMatrix(actual, predicted, options = {}) {
  const a = labels(actual, 'actual');
  const p = labels(predicted, 'predicted');
  if (a.length !== p.length) throw new RangeError('confusionMatrix: series differ in length');
  const order = options.labels ? [...options.labels].sort(compare) : uniqueSorted([...a, ...p]);
  const index = new Map(order.map((label, i) => [label, i]));
  const grid = order.map(() => new Array(order.length).fill(0));
  for (let i = 0; i < a.length; i++) {
    if (!index.has(a[i]) || !index.has(p[i])) throw new RangeError('confusionMatrix: label outside the class list');
    grid[index.get(a[i])][index.get(p[i])]++;
  }
  return { labels: order, matrix: grid };
}

/**
 * Binary precision, recall and F1.
 * @param {Array<string|number>} actual
 * @param {Array<string|number>} predicted
 * @param {{positive?: string|number}} [options]
 */
export function precisionRecallF1(actual, predicted, options = {}) {
  const a = labels(actual, 'actual');
  const p = labels(predicted, 'predicted');
  if (a.length !== p.length) throw new RangeError('precisionRecallF1: series differ in length');
  const positive = options.positive == null ? 1 : options.positive;
  let tp = 0;
  let fp = 0;
  let fn = 0;
  for (let i = 0; i < a.length; i++) {
    if (p[i] === positive && a[i] === positive) tp++;
    else if (p[i] === positive) fp++;
    else if (a[i] === positive) fn++;
  }
  const precision = tp + fp === 0 ? 0 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 0 : tp / (tp + fn);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return { precision, recall, f1, support: tp + fn };
}

/**
 * Per-class, macro and weighted classification report.
 * @param {Array<string|number>} actual
 * @param {Array<string|number>} predicted
 */
export function classificationReport(actual, predicted) {
  const { labels: order, matrix: gridInput } = confusionMatrix(actual, predicted);
  const perClass = {};
  let macroPrecision = 0;
  let macroRecall = 0;
  let macroF1 = 0;
  let weightedF1 = 0;
  let total = 0;
  for (let i = 0; i < order.length; i++) {
    const tp = gridInput[i][i];
    let rowTotal = 0;
    let columnTotal = 0;
    for (let j = 0; j < order.length; j++) {
      rowTotal += gridInput[i][j];
      columnTotal += gridInput[j][i];
    }
    total += rowTotal;
    const precision = columnTotal === 0 ? 0 : tp / columnTotal;
    const recall = rowTotal === 0 ? 0 : tp / rowTotal;
    const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
    perClass[String(order[i])] = { precision, recall, f1, support: rowTotal };
    macroPrecision += precision;
    macroRecall += recall;
    macroF1 += f1;
    weightedF1 += f1 * rowTotal;
  }
  const classes = order.length;
  return {
    accuracy: accuracy(actual, predicted),
    perClass,
    macro: { precision: macroPrecision / classes, recall: macroRecall / classes, f1: macroF1 / classes },
    weighted: { f1: total === 0 ? 0 : weightedF1 / total },
  };
}

/**
 * ROC curve and area under it for binary scores.
 * @param {Array<string|number>} actual
 * @param {number[]} scores probability of the positive class
 * @param {{positive?: string|number}} [options]
 */
export function rocCurve(actual, scores, options = {}) {
  const a = labels(actual, 'actual');
  const s = vector(scores, 'scores');
  if (a.length !== s.length) throw new RangeError('rocCurve: series differ in length');
  const positive = options.positive == null ? 1 : options.positive;
  const points = [{ threshold: Infinity, fpr: 0, tpr: 0 }];
  const thresholds = [...new Set(s)].sort((x, y) => y - x);
  const positives = a.filter((value) => value === positive).length;
  const negatives = a.length - positives;
  if (positives === 0 || negatives === 0) throw new RangeError('rocCurve: need both classes');
  for (const threshold of thresholds) {
    let tp = 0;
    let fp = 0;
    for (let i = 0; i < a.length; i++) {
      if (s[i] >= threshold) {
        if (a[i] === positive) tp++;
        else fp++;
      }
    }
    points.push({ threshold, fpr: fp / negatives, tpr: tp / positives });
  }
  points.push({ threshold: -Infinity, fpr: 1, tpr: 1 });
  let auc = 0;
  for (let i = 1; i < points.length; i++) {
    auc += ((points[i].fpr - points[i - 1].fpr) * (points[i].tpr + points[i - 1].tpr)) / 2;
  }
  return { points, auc };
}

/** @param {Array<number>} actual @param {Array<number>} predicted @returns {number} */
export function mae(actual, predicted) {
  const a = vector(actual, 'actual');
  const p = vector(predicted, 'predicted');
  if (a.length !== p.length) throw new RangeError('mae: series differ in length');
  let total = 0;
  for (let i = 0; i < a.length; i++) total += abs(a[i] - p[i]);
  return total / a.length;
}

/** @param {Array<number>} actual @param {Array<number>} predicted @returns {number} */
export function mse(actual, predicted) {
  const a = vector(actual, 'actual');
  const p = vector(predicted, 'predicted');
  if (a.length !== p.length) throw new RangeError('mse: series differ in length');
  let total = 0;
  for (let i = 0; i < a.length; i++) total += (a[i] - p[i]) ** 2;
  return total / a.length;
}

/** @param {Array<number>} actual @param {Array<number>} predicted @returns {number} */
export function rmse(actual, predicted) {
  return sqrt(mse(actual, predicted));
}

/** @param {Array<number>} actual @param {Array<number>} predicted @returns {number} */
export function r2(actual, predicted) {
  const a = vector(actual, 'actual');
  const p = vector(predicted, 'predicted');
  if (a.length !== p.length) throw new RangeError('r2: series differ in length');
  const mu = mean(a);
  let sse = 0;
  let sst = 0;
  for (let i = 0; i < a.length; i++) {
    sse += (a[i] - p[i]) ** 2;
    sst += (a[i] - mu) ** 2;
  }
  return sst === 0 ? (sse === 0 ? 1 : 0) : 1 - sse / sst;
}

/** @param {Array<number>} actual @param {Array<number>} predicted @returns {number} */
export function mape(actual, predicted) {
  const a = vector(actual, 'actual');
  const p = vector(predicted, 'predicted');
  if (a.length !== p.length) throw new RangeError('mape: series differ in length');
  let total = 0;
  let count = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === 0) continue;
    total += abs((a[i] - p[i]) / a[i]);
    count++;
  }
  if (count === 0) throw new RangeError('mape: actual values are all zero');
  return (total / count) * 100;
}
