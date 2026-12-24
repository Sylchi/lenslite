/**
 * Statistical analysis, inference and forecasting for the portable standard
 * library.
 *
 * The module is arithmetic over arrays: no sampling engine, no data frames and
 * no external tables. Everything is deterministic except the helpers that take
 * an explicit `seed` (`bootstrapMeanCI`, `shuffle`, `sampleNormal`), which use
 * mulberry32 so a seed reproduces a run exactly.
 *
 * Numerical methods and their limits:
 *   - `normalCdf` uses the Numerical Recipes erfc rational approximation
 *     (relative error < 1.2e-7); `normalQuantile` is the Acklam rational
 *     approximation refined by one Halley step (|error| < 1e-12).
 *   - Student-t and F cdfs use the regularized incomplete beta function with
 *     a Lentz continued fraction (converges to ~3e-14).
 *   - Chi-square cdf and Poisson tail use the regularized incomplete gamma
 *     function (series below a+1, continued fraction above).
 *   - Quantiles invert a monotone cdf by bisection to 1e-10.
 *   - OLS/ridge/logistic solve normal or Newton systems with Gaussian
 *     elimination and partial pivoting; singular systems throw.
 *
 * Regression and time-series functions expect finite numeric input. Undefined,
 * NaN or infinite entries throw instead of producing a silent NaN.
 */

import {
  PI, abs, ceil, cos, exp, floor, imul, log, log2, max as mathMax, min as mathMin,
  sign, sin, sqrt,
} from './libm.js';

/** @param {unknown} value @param {string} name @returns {number} */
function finite(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${name}: expected a finite number`);
  }
  return value;
}

/**
 * Validate a numeric array and return a plain copy.
 * @param {ArrayLike<number>} values
 * @param {string} [name]
 * @returns {number[]}
 */
function numbers(values, name = 'values') {
  if (!values || typeof values.length !== 'number') {
    throw new TypeError(`${name}: expected an array of numbers`);
  }
  const out = new Array(values.length);
  for (let i = 0; i < values.length; i++) out[i] = finite(values[i], `${name}[${i}]`);
  return out;
}

/** @param {number[]} values @param {string} name @returns {void} */
function nonEmpty(values, name) {
  if (values.length === 0) throw new RangeError(`${name}: expected at least one value`);
}

/** @param {number} n @param {string} name @returns {number} */
function positiveInteger(n, name) {
  if (!Number.isInteger(n) || n <= 0) throw new RangeError(`${name}: expected a positive integer`);
  return n;
}

/**
 * A small fast seeded PRNG (mulberry32).
 * @param {number} seed
 * @returns {() => number} generator returning uniforms in [0, 1)
 */
export function mulberry32(seed) {
  let state = (Number(seed) >>> 0) || 0x9e3779b9;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = imul(t ^ (t >>> 15), t | 1);
    t ^= t + imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** @param {number[]} values @returns {number} */
export function sum(values) {
  const v = numbers(values);
  let total = 0;
  for (let i = 0; i < v.length; i++) total += v[i];
  return total;
}

/** @param {number[]} values @returns {number} */
export function sumOfSquares(values) {
  const v = numbers(values);
  let total = 0;
  for (let i = 0; i < v.length; i++) total += v[i] * v[i];
  return total;
}

/** @param {number[]} values @returns {number} */
export function mean(values) {
  const v = numbers(values);
  nonEmpty(v);
  let total = 0;
  for (let i = 0; i < v.length; i++) total += v[i];
  return total / v.length;
}

/**
 * @param {number[]} values
 * @param {number[]} weights
 * @returns {number}
 */
export function weightedMean(values, weights) {
  const v = numbers(values);
  const w = numbers(weights, 'weights');
  if (v.length !== w.length) throw new RangeError('weightedMean: values and weights differ in length');
  let total = 0;
  let weight = 0;
  for (let i = 0; i < v.length; i++) {
    if (w[i] < 0) throw new RangeError('weightedMean: weights must be non-negative');
    total += v[i] * w[i];
    weight += w[i];
  }
  if (weight === 0) throw new RangeError('weightedMean: weights sum to zero');
  return total / weight;
}

/**
 * Sample or population variance.
 * @param {number[]} values
 * @param {{population?: boolean}} [options]
 * @returns {number}
 */
export function variance(values, options = {}) {
  const v = numbers(values);
  nonEmpty(v);
  if (v.length === 1 && !options.population) return 0;
  const mu = mean(v);
  let total = 0;
  for (let i = 0; i < v.length; i++) {
    const d = v[i] - mu;
    total += d * d;
  }
  return options.population ? total / v.length : total / (v.length - 1);
}

/** @param {number[]} values @param {{population?: boolean}} [options] @returns {number} */
export function standardDeviation(values, options = {}) {
  return sqrt(variance(values, options));
}

/**
 * Covariance of two equal-length series.
 * @param {number[]} a
 * @param {number[]} b
 * @param {{population?: boolean}} [options]
 * @returns {number}
 */
export function covariance(a, b, options = {}) {
  const x = numbers(a, 'a');
  const y = numbers(b, 'b');
  if (x.length !== y.length) throw new RangeError('covariance: series differ in length');
  nonEmpty(x);
  if (x.length === 1 && !options.population) return 0;
  const mx = mean(x);
  const my = mean(y);
  let total = 0;
  for (let i = 0; i < x.length; i++) total += (x[i] - mx) * (y[i] - my);
  return options.population ? total / x.length : total / (x.length - 1);
}

/**
 * Sample skewness (bias-corrected, type 2).
 * @param {number[]} values
 * @returns {number}
 */
export function skewness(values) {
  const v = numbers(values);
  nonEmpty(v);
  if (v.length < 3) return 0;
  const n = v.length;
  const mu = mean(v);
  const s = standardDeviation(v);
  if (s === 0) return 0;
  let total = 0;
  for (let i = 0; i < n; i++) total += ((v[i] - mu) / s) ** 3;
  return (n / ((n - 1) * (n - 2))) * total;
}

/**
 * Excess kurtosis (bias-corrected).
 * @param {number[]} values
 * @returns {number}
 */
export function kurtosis(values) {
  const v = numbers(values);
  nonEmpty(v);
  if (v.length < 4) return 0;
  const n = v.length;
  const mu = mean(v);
  const s = standardDeviation(v);
  if (s === 0) return 0;
  let total = 0;
  for (let i = 0; i < n; i++) total += ((v[i] - mu) / s) ** 4;
  return ((n * (n + 1)) / ((n - 1) * (n - 2) * (n - 3))) * total
    - (3 * (n - 1) ** 2) / ((n - 2) * (n - 3));
}

/** @param {number[]} values @returns {number} */
export function minimum(values) {
  const v = numbers(values);
  nonEmpty(v);
  let m = v[0];
  for (let i = 1; i < v.length; i++) if (v[i] < m) m = v[i];
  return m;
}

/** @param {number[]} values @returns {number} */
export function maximum(values) {
  const v = numbers(values);
  nonEmpty(v);
  let m = v[0];
  for (let i = 1; i < v.length; i++) if (v[i] > m) m = v[i];
  return m;
}

/** @param {number[]} values @returns {number} */
export function range(values) {
  return maximum(values) - minimum(values);
}

/** @param {number[]} values @returns {number} */
export function median(values) {
  return quantile(values, 0.5);
}

/** @param {number[]} values @returns {number} */
export function mode(values) {
  const v = numbers(values);
  nonEmpty(v);
  const counts = new Map();
  let best = v[0];
  let bestCount = 0;
  for (const value of v) {
    const count = (counts.get(value) || 0) + 1;
    counts.set(value, count);
    if (count > bestCount || (count === bestCount && value < best)) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Linear-interpolation quantile (R type 7).
 * @param {number[]} values
 * @param {number} p in [0, 1]
 * @returns {number}
 */
export function quantile(values, p) {
  const v = numbers(values);
  nonEmpty(v);
  if (!Number.isFinite(p) || p < 0 || p > 1) throw new RangeError('quantile: p must be in [0, 1]');
  const sorted = Float64Array.from(v).sort();
  if (sorted.length === 1) return sorted[0];
  const h = (sorted.length - 1) * p;
  const lo = floor(h);
  const hi = ceil(h);
  return sorted[lo] + (h - lo) * (sorted[hi] - sorted[lo]);
}

/**
 * @param {number[]} values
 * @param {number[]} ps fractions in [0, 1]
 * @returns {number[]}
 */
export function percentiles(values, ps) {
  const v = numbers(values);
  return numbers(ps, 'ps').map((p) => quantile(v, p));
}

/** @param {number[]} values @returns {number} */
export function iqr(values) {
  return quantile(values, 0.75) - quantile(values, 0.25);
}

/** @param {number[]} values @returns {number} */
export function geometricMean(values) {
  const v = numbers(values);
  nonEmpty(v);
  let total = 0;
  for (let i = 0; i < v.length; i++) {
    if (v[i] <= 0) throw new RangeError('geometricMean: values must be positive');
    total += log(v[i]);
  }
  return exp(total / v.length);
}

/** @param {number[]} values @returns {number} */
export function harmonicMean(values) {
  const v = numbers(values);
  nonEmpty(v);
  let total = 0;
  for (let i = 0; i < v.length; i++) {
    if (v[i] === 0) throw new RangeError('harmonicMean: values must be non-zero');
    total += 1 / v[i];
  }
  return v.length / total;
}

/**
 * @param {number[]} values
 * @param {number} fraction per-tail fraction in [0, 0.5)
 * @returns {number}
 */
export function trimmedMean(values, fraction) {
  const v = numbers(values);
  nonEmpty(v);
  if (!(fraction >= 0 && fraction < 0.5)) {
    throw new RangeError('trimmedMean: fraction must be in [0, 0.5)');
  }
  const sorted = Float64Array.from(v).sort();
  const cut = floor(sorted.length * fraction);
  let total = 0;
  for (let i = cut; i < sorted.length - cut; i++) total += sorted[i];
  return total / (sorted.length - 2 * cut);
}

/** Median absolute deviation. @param {number[]} values @returns {number} */
export function mad(values) {
  const v = numbers(values);
  const m = median(v);
  return median(v.map((x) => abs(x - m)));
}

/**
 * Shannon entropy in bits.
 * @param {number[]} values non-negative weights or counts
 * @returns {number}
 */
export function shannonEntropy(values) {
  const v = numbers(values);
  nonEmpty(v);
  let total = 0;
  for (let i = 0; i < v.length; i++) {
    if (v[i] < 0) throw new RangeError('shannonEntropy: values must be non-negative');
    total += v[i];
  }
  if (total === 0) throw new RangeError('shannonEntropy: values sum to zero');
  let h = 0;
  for (let i = 0; i < v.length; i++) {
    if (v[i] === 0) continue;
    const p = v[i] / total;
    h -= p * log2(p);
  }
  return h;
}

/** @param {number[]} values @returns {number[]} */
export function zscore(values) {
  const v = numbers(values);
  const mu = mean(v);
  const sd = standardDeviation(v);
  if (sd === 0) return v.map(() => 0);
  return v.map((x) => (x - mu) / sd);
}

/** @param {number[]} values @returns {number[]} */
export function standardize(values) {
  return zscore(values);
}

/**
 * @param {number[]} values
 * @param {{bins?: number, min?: number, max?: number}} [options]
 * @returns {{edges: number[], counts: number[], binWidth: number}}
 */
export function histogram(values, options = {}) {
  const v = numbers(values);
  nonEmpty(v);
  const bins = options.bins == null ? 10 : positiveInteger(options.bins, 'bins');
  const lo = options.min == null ? minimum(v) : finite(options.min, 'min');
  const hi = options.max == null ? maximum(v) : finite(options.max, 'max');
  if (hi <= lo) throw new RangeError('histogram: max must be greater than min');
  const width = (hi - lo) / bins;
  const counts = new Array(bins).fill(0);
  const edges = new Array(bins + 1);
  for (let i = 0; i <= bins; i++) edges[i] = lo + i * width;
  for (const value of v) {
    if (value < lo || value > hi) continue;
    let index = floor((value - lo) / width);
    if (index === bins) index = bins - 1;
    counts[index]++;
  }
  return { edges, counts, binWidth: width };
}

/** @param {number[]} values @returns {object} */
export function summary(values) {
  const v = numbers(values);
  nonEmpty(v);
  const sorted = Float64Array.from(v).sort();
  return {
    n: v.length,
    min: sorted[0],
    q1: quantile(sorted, 0.25),
    median: quantile(sorted, 0.5),
    q3: quantile(sorted, 0.75),
    max: sorted[sorted.length - 1],
    mean: mean(v),
    stdDev: standardDeviation(v),
    variance: variance(v),
    skewness: skewness(v),
    kurtosis: kurtosis(v),
  };
}

/** @param {number[]} a @param {number[]} b @returns {number} */
export function pearson(a, b) {
  const x = numbers(a, 'a');
  const y = numbers(b, 'b');
  if (x.length !== y.length) throw new RangeError('pearson: series differ in length');
  nonEmpty(x);
  const mx = mean(x);
  const my = mean(y);
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < x.length; i++) {
    const dx = x[i] - mx;
    const dy = y[i] - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  if (sxx === 0 || syy === 0) return 0;
  return sxy / sqrt(sxx * syy);
}

/** @param {number[]} values @returns {number[]} average ranks, ties share a rank */
function averageRanks(values) {
  const index = values.map((value, i) => [value, i]).sort((p, q) => p[0] - q[0]);
  const ranks = new Array(values.length);
  let i = 0;
  while (i < index.length) {
    let j = i;
    while (j + 1 < index.length && index[j + 1][0] === index[i][0]) j++;
    const rank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[index[k][1]] = rank;
    i = j + 1;
  }
  return ranks;
}

/** @param {number[]} a @param {number[]} b @returns {number} */
export function spearman(a, b) {
  const x = numbers(a, 'a');
  const y = numbers(b, 'b');
  if (x.length !== y.length) throw new RangeError('spearman: series differ in length');
  return pearson(averageRanks(x), averageRanks(y));
}

/** Kendall tau-b. @param {number[]} a @param {number[]} b @returns {number} */
export function kendallTau(a, b) {
  const x = numbers(a, 'a');
  const y = numbers(b, 'b');
  if (x.length !== y.length) throw new RangeError('kendallTau: series differ in length');
  const n = x.length;
  let concordant = 0;
  let discordant = 0;
  let tiesX = 0;
  let tiesY = 0;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const dx = sign(x[i] - x[j]);
      const dy = sign(y[i] - y[j]);
      if (dx === 0 && dy === 0) {
        tiesX++;
        tiesY++;
        continue;
      }
      if (dx === 0) tiesX++;
      else if (dy === 0) tiesY++;
      else if (dx === dy) concordant++;
      else discordant++;
    }
  }
  const n0 = (n * (n - 1)) / 2;
  const denominator = sqrt((n0 - tiesX) * (n0 - tiesY));
  return denominator === 0 ? 0 : (concordant - discordant) / denominator;
}

/**
 * Pairwise Pearson correlations between columns of a sample matrix.
 * @param {number[][]} rows
 * @returns {number[][]}
 */
export function correlationMatrix(rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new TypeError('correlationMatrix: expected a non-empty matrix');
  }
  const width = rows[0].length;
  if (width === 0) throw new RangeError('correlationMatrix: rows are empty');
  const columns = new Array(width);
  for (let c = 0; c < width; c++) columns[c] = rows.map((row) => finite(row[c], `rows[][${c}]`));
  const out = new Array(width);
  for (let i = 0; i < width; i++) {
    out[i] = new Array(width);
    for (let j = 0; j < width; j++) out[i][j] = i === j ? 1 : pearson(columns[i], columns[j]);
  }
  return out;
}

/**
 * Cross-tabulate two label series.
 * @param {Array<string|number>} rows
 * @param {Array<string|number>} columns
 * @returns {{rowLabels: Array<string|number>, columnLabels: Array<string|number>, matrix: number[][]}}
 */
export function contingencyTable(rows, columns) {
  if (!Array.isArray(rows) || !Array.isArray(columns)) {
    throw new TypeError('contingencyTable: expected label arrays');
  }
  if (rows.length !== columns.length) {
    throw new RangeError('contingencyTable: label series differ in length');
  }
  const rowLabels = [...new Set(rows)].sort();
  const columnLabels = [...new Set(columns)].sort();
  const matrix = rowLabels.map(() => new Array(columnLabels.length).fill(0));
  for (let i = 0; i < rows.length; i++) {
    matrix[rowLabels.indexOf(rows[i])][columnLabels.indexOf(columns[i])]++;
  }
  return { rowLabels, columnLabels, matrix };
}

/* ---------------------------------------------------------------------------
 * Distribution functions
 * ------------------------------------------------------------------------- */

const LANCZOS = [
  676.5203681218851, -1259.1392167224028, 771.32342877765313,
  -176.61502916214059, 12.507343278686905, -0.13857109526572012,
  9.9843695780195716e-6, 1.5056327351493116e-7,
];

/** @param {number} x @returns {number} */
function logGamma(x) {
  if (x < 0.5) return log(PI / sin(PI * x)) - logGamma(1 - x);
  x -= 1;
  let a = 0.99999999999980993;
  const t = x + 7.5;
  for (let i = 0; i < LANCZOS.length; i++) a += LANCZOS[i] / (x + i + 1);
  return 0.5 * log(2 * PI) + (x + 0.5) * log(t) - t + log(a);
}

/** @param {number} x @returns {number} */
function erfc(x) {
  const z = abs(x);
  const t = 2 / (2 + z);
  const ty = 4 * t - 2;
  const cof = [
    -1.3026537197817094, 6.4196979235649026e-1, 1.9476473204185836e-2,
    -9.561514786808631e-3, -9.46595344482036e-4, 3.66839497852761e-4,
    4.2523324806907e-5, -2.0278578112534e-5, -1.624290004647e-6,
    1.303655835580e-6, 1.5626441722e-8, -8.5238095915e-8, 6.529054439e-9,
    5.059343495e-9, -9.91364156e-10, -2.27365122e-10, 9.6467911e-11,
    2.394038e-12, -6.886027e-12, 8.94487e-13, 3.13092e-13, -1.12708e-13,
    3.81e-16, 7.106e-15,
  ];
  let d = 0;
  let dd = 0;
  for (let j = cof.length - 1; j > 0; j--) {
    const tmp = d;
    d = ty * d - dd + cof[j];
    dd = tmp;
  }
  const ans = t * exp(-z * z + 0.5 * (cof[0] + ty * d) - dd);
  return x >= 0 ? ans : 2 - ans;
}

/** @param {number} x @returns {number} */
function erf(x) {
  return 1 - erfc(x);
}

/** @param {number} a @param {number} b @param {number} x @returns {number} */
function betaContinuedFraction(a, b, x) {
  const maxIterations = 300;
  const eps = 3e-14;
  const fpmin = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (abs(d) < fpmin) d = fpmin;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= maxIterations; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (abs(d) < fpmin) d = fpmin;
    c = 1 + aa / c;
    if (abs(c) < fpmin) c = fpmin;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (abs(d) < fpmin) d = fpmin;
    c = 1 + aa / c;
    if (abs(c) < fpmin) c = fpmin;
    d = 1 / d;
    const delta = d * c;
    h *= delta;
    if (abs(delta - 1) < eps) break;
  }
  return h;
}

/** Regularized incomplete beta I_x(a, b). */
function incompleteBeta(a, b, x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = exp(
    logGamma(a + b) - logGamma(a) - logGamma(b) + a * log(x) + b * log(1 - x),
  );
  if (x < (a + 1) / (a + b + 2)) return (bt * betaContinuedFraction(a, b, x)) / a;
  return 1 - (bt * betaContinuedFraction(b, a, 1 - x)) / b;
}

/** Regularized lower incomplete gamma P(a, x). */
function gammaP(a, x) {
  if (x < 0 || a <= 0) throw new RangeError('gammaP: invalid arguments');
  if (x === 0) return 0;
  if (x < a + 1) {
    let ap = a;
    let term = 1 / a;
    let total = term;
    for (let n = 0; n < 500; n++) {
      ap += 1;
      term *= x / ap;
      total += term;
      if (abs(term) < abs(total) * 1e-15) break;
    }
    return total * exp(-x + a * log(x) - logGamma(a));
  }
  return 1 - gammaQ(a, x);
}

/** Regularized upper incomplete gamma Q(a, x). */
function gammaQ(a, x) {
  if (x < a + 1) return 1 - gammaP(a, x);
  const fpmin = 1e-300;
  let b = x + 1 - a;
  let c = 1 / fpmin;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i <= 500; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (abs(d) < fpmin) d = fpmin;
    c = b + an / c;
    if (abs(c) < fpmin) c = fpmin;
    d = 1 / d;
    const delta = d * c;
    h *= delta;
    if (abs(delta - 1) < 1e-15) break;
  }
  return exp(-x + a * log(x) - logGamma(a)) * h;
}

/** @param {number} x @param {number} mu @param {number} sigma @returns {number} */
export function normalPdf(x, mu = 0, sigma = 1) {
  finite(x, 'x');
  finite(mu, 'mu');
  if (!(sigma > 0)) throw new RangeError('normalPdf: sigma must be positive');
  const z = (x - mu) / sigma;
  return exp(-0.5 * z * z) / (sigma * sqrt(2 * PI));
}

/** @param {number} x @param {number} mu @param {number} sigma @returns {number} */
export function normalCdf(x, mu = 0, sigma = 1) {
  finite(x, 'x');
  finite(mu, 'mu');
  if (!(sigma > 0)) throw new RangeError('normalCdf: sigma must be positive');
  return 0.5 * erfc(-(x - mu) / (sigma * sqrt(2)));
}

/** Inverse standard normal cdf (Acklam + Halley refinement). */
export function normalQuantile(p, mu = 0, sigma = 1) {
  if (!(p >= 0 && p <= 1)) throw new RangeError('normalQuantile: p must be in [0, 1]');
  finite(mu, 'mu');
  if (!(sigma > 0)) throw new RangeError('normalQuantile: sigma must be positive');
  if (p === 0) return -Infinity;
  if (p === 1) return Infinity;
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
    1.383577518672690e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
    6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838,
    -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996,
    3.754408661907416];
  const pLow = 0.02425;
  let q;
  let r;
  let x;
  if (p < pLow) {
    q = sqrt(-2 * log(p));
    x = (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5])
      / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  } else if (p <= 1 - pLow) {
    q = p - 0.5;
    r = q * q;
    x = (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q
      / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  } else {
    q = sqrt(-2 * log(1 - p));
    x = -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5])
      / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  const e = normalCdf(x) - p;
  const u = e * sqrt(2 * PI) * exp(0.5 * x * x);
  x -= u / (1 + 0.5 * x * u);
  return mu + sigma * x;
}

/** @param {number} k @param {number} n @param {number} p @returns {number} */
export function binomialPmf(k, n, p) {
  if (!Number.isInteger(n) || n < 0) throw new RangeError('binomialPmf: n must be a non-negative integer');
  if (!Number.isInteger(k) || k < 0 || k > n) return 0;
  if (!(p >= 0 && p <= 1)) throw new RangeError('binomialPmf: p must be in [0, 1]');
  if (p === 0) return k === 0 ? 1 : 0;
  if (p === 1) return k === n ? 1 : 0;
  return exp(
    logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1)
    + k * log(p) + (n - k) * log(1 - p),
  );
}

/** @param {number} k @param {number} n @param {number} p @returns {number} */
export function binomialCdf(k, n, p) {
  if (!Number.isInteger(n) || n < 0) throw new RangeError('binomialCdf: n must be a non-negative integer');
  if (k < 0) return 0;
  if (k >= n) return 1;
  let total = 0;
  for (let i = 0; i <= floor(k); i++) total += binomialPmf(i, n, p);
  return mathMin(1, total);
}

/** @param {number} k @param {number} lambda @returns {number} */
export function poissonPmf(k, lambda) {
  if (!Number.isInteger(k) || k < 0) throw new RangeError('poissonPmf: k must be a non-negative integer');
  if (!(lambda > 0)) throw new RangeError('poissonPmf: lambda must be positive');
  return exp(-lambda + k * log(lambda) - logGamma(k + 1));
}

/** @param {number} k @param {number} lambda @returns {number} */
export function poissonCdf(k, lambda) {
  if (!(lambda > 0)) throw new RangeError('poissonCdf: lambda must be positive');
  if (k < 0) return 0;
  return gammaQ(floor(k) + 1, lambda);
}

/** @param {number} x @param {number} lo @param {number} hi @returns {number} */
export function uniformPdf(x, lo = 0, hi = 1) {
  if (!(hi > lo)) throw new RangeError('uniformPdf: hi must be greater than lo');
  return x >= lo && x <= hi ? 1 / (hi - lo) : 0;
}

/** @param {number} x @param {number} lo @param {number} hi @returns {number} */
export function uniformCdf(x, lo = 0, hi = 1) {
  if (!(hi > lo)) throw new RangeError('uniformCdf: hi must be greater than lo');
  if (x <= lo) return 0;
  if (x >= hi) return 1;
  return (x - lo) / (hi - lo);
}

/** @param {number} t @param {number} df @returns {number} */
export function studentTPdf(t, df) {
  if (!(df > 0)) throw new RangeError('studentTPdf: df must be positive');
  return exp(
    logGamma((df + 1) / 2) - logGamma(df / 2) - 0.5 * log(df * PI)
    - ((df + 1) / 2) * log(1 + (t * t) / df),
  );
}

/** @param {number} t @param {number} df @returns {number} */
export function studentTCdf(t, df) {
  if (!(df > 0)) throw new RangeError('studentTCdf: df must be positive');
  const x = df / (df + t * t);
  const tail = 0.5 * incompleteBeta(df / 2, 0.5, x);
  return t >= 0 ? 1 - tail : tail;
}

/** @param {number} p @param {number} df @returns {number} */
export function studentTQuantile(p, df) {
  if (!(p > 0 && p < 1)) throw new RangeError('studentTQuantile: p must be in (0, 1)');
  if (!(df > 0)) throw new RangeError('studentTQuantile: df must be positive');
  return bisect((x) => studentTCdf(x, df) - p, -1e4, 1e4);
}

/** @param {number} x @param {number} df @returns {number} */
export function chiSquarePdf(x, df) {
  if (!(df > 0)) throw new RangeError('chiSquarePdf: df must be positive');
  if (x < 0) return 0;
  if (x === 0) return df === 2 ? 0.5 : 0;
  return exp((df / 2 - 1) * log(x) - x / 2 - logGamma(df / 2) - (df / 2) * log(2));
}

/** @param {number} x @param {number} df @returns {number} */
export function chiSquareCdf(x, df) {
  if (!(df > 0)) throw new RangeError('chiSquareCdf: df must be positive');
  if (x <= 0) return 0;
  return gammaP(df / 2, x / 2);
}

/** @param {number} p @param {number} df @returns {number} */
export function chiSquareQuantile(p, df) {
  if (!(p > 0 && p < 1)) throw new RangeError('chiSquareQuantile: p must be in (0, 1)');
  return bisect((x) => chiSquareCdf(x, df) - p, 0, 1e6);
}

/** @param {number} x @param {number} d1 @param {number} d2 @returns {number} */
export function fPdf(x, d1, d2) {
  if (!(d1 > 0) || !(d2 > 0)) throw new RangeError('fPdf: degrees of freedom must be positive');
  if (x <= 0) return 0;
  return exp(
    0.5 * (d1 * log(d1) + d2 * log(d2)) + (d1 / 2 - 1) * log(x)
    - 0.5 * (d1 + d2) * log(d1 * x + d2) - (logGamma(d1 / 2) + logGamma(d2 / 2) - logGamma((d1 + d2) / 2)),
  );
}

/** @param {number} x @param {number} d1 @param {number} d2 @returns {number} */
export function fCdf(x, d1, d2) {
  if (!(d1 > 0) || !(d2 > 0)) throw new RangeError('fCdf: degrees of freedom must be positive');
  if (x <= 0) return 0;
  return incompleteBeta(d1 / 2, d2 / 2, (d1 * x) / (d1 * x + d2));
}

/** @param {(x: number) => number} fn @param {number} lo @param {number} hi @returns {number} */
function bisect(fn, lo, hi) {
  let a = lo;
  let b = hi;
  let fa = fn(a);
  for (let i = 0; i < 200; i++) {
    const mid = (a + b) / 2;
    const fm = fn(mid);
    if (fm === 0 || b - a < 1e-11) return mid;
    if (sign(fm) === sign(fa)) {
      a = mid;
      fa = fm;
    } else {
      b = mid;
    }
  }
  return (a + b) / 2;
}

/* ---------------------------------------------------------------------------
 * Hypothesis tests and effect sizes
 * ------------------------------------------------------------------------- */

/**
 * One-sample t test.
 * @param {number[]} values
 * @param {number} [mu]
 * @returns {{t: number, df: number, pValue: number, mean: number, standardError: number}}
 */
export function tTestOneSample(values, mu = 0) {
  const v = numbers(values);
  nonEmpty(v);
  if (v.length < 2) throw new RangeError('tTestOneSample: expected at least two values');
  finite(mu, 'mu');
  const m = mean(v);
  const se = standardDeviation(v) / sqrt(v.length);
  const t = se === 0 ? (m === mu ? 0 : Infinity) : (m - mu) / se;
  const df = v.length - 1;
  return { t, df, pValue: 2 * (1 - studentTCdf(abs(t), df)), mean: m, standardError: se };
}

/**
 * Two-sample t test (Welch by default).
 * @param {number[]} a
 * @param {number[]} b
 * @param {{pooled?: boolean}} [options]
 */
export function tTestTwoSample(a, b, options = {}) {
  const x = numbers(a, 'a');
  const y = numbers(b, 'b');
  if (x.length < 2 || y.length < 2) throw new RangeError('tTestTwoSample: each sample needs two values');
  const mx = mean(x);
  const my = mean(y);
  if (options.pooled) {
    const n1 = x.length;
    const n2 = y.length;
    const sp2 = ((n1 - 1) * variance(x) + (n2 - 1) * variance(y)) / (n1 + n2 - 2);
    const se = sqrt(sp2 * (1 / n1 + 1 / n2));
    const t = se === 0 ? 0 : (mx - my) / se;
    const df = n1 + n2 - 2;
    return { t, df, pValue: 2 * (1 - studentTCdf(abs(t), df)), meanDifference: mx - my, standardError: se };
  }
  const vx = variance(x) / x.length;
  const vy = variance(y) / y.length;
  const se = sqrt(vx + vy);
  const t = se === 0 ? 0 : (mx - my) / se;
  const df = (vx + vy) ** 2 / ((vx * vx) / (x.length - 1) + (vy * vy) / (y.length - 1));
  return { t, df, pValue: 2 * (1 - studentTCdf(abs(t), df)), meanDifference: mx - my, standardError: se };
}

/** @param {number[]} a @param {number[]} b @returns {{t: number, df: number, pValue: number, meanDifference: number}} */
export function tTestPaired(a, b) {
  const x = numbers(a, 'a');
  const y = numbers(b, 'b');
  if (x.length !== y.length) throw new RangeError('tTestPaired: samples differ in length');
  const differences = x.map((value, i) => value - y[i]);
  const result = tTestOneSample(differences, 0);
  return {
    t: result.t,
    df: result.df,
    pValue: result.pValue,
    meanDifference: mean(differences),
  };
}

/** @param {number[]} values @param {number} mu @param {number} [sigma] */
export function zTest(values, mu, sigma) {
  const v = numbers(values);
  nonEmpty(v);
  finite(mu, 'mu');
  const s = sigma == null ? standardDeviation(v) : finite(sigma, 'sigma');
  if (!(s > 0)) throw new RangeError('zTest: sigma must be positive');
  const z = (mean(v) - mu) / (s / sqrt(v.length));
  return { z, pValue: 2 * (1 - normalCdf(abs(z))) };
}

/** @param {number[]} observed @param {number[]} [expected] */
export function chiSquareGoodnessOfFit(observed, expected) {
  const o = numbers(observed, 'observed');
  nonEmpty(o);
  const e = expected == null ? o.map(() => sum(o) / o.length) : numbers(expected, 'expected');
  if (o.length !== e.length) throw new RangeError('chiSquareGoodnessOfFit: series differ in length');
  let statistic = 0;
  for (let i = 0; i < o.length; i++) {
    if (!(e[i] > 0)) throw new RangeError('chiSquareGoodnessOfFit: expected counts must be positive');
    statistic += (o[i] - e[i]) ** 2 / e[i];
  }
  const df = o.length - 1;
  return { statistic, df, pValue: 1 - chiSquareCdf(statistic, df) };
}

/** @param {number[][]} table contingency table with positive margins */
export function chiSquareIndependence(table) {
  if (!Array.isArray(table) || table.length < 2) {
    throw new TypeError('chiSquareIndependence: expected a table with at least two rows');
  }
  const rows = table.map((row, i) => numbers(row, `table[${i}]`));
  const cols = rows[0].length;
  if (cols < 2 || rows.some((row) => row.length !== cols)) {
    throw new RangeError('chiSquareIndependence: table must be rectangular with at least two columns');
  }
  const rowTotals = rows.map((row) => sum(row));
  const colTotals = new Array(cols).fill(0);
  for (const row of rows) for (let c = 0; c < cols; c++) colTotals[c] += row[c];
  const total = sum(rowTotals);
  if (!(total > 0)) throw new RangeError('chiSquareIndependence: table is empty');
  let statistic = 0;
  const expected = rows.map((row, r) => row.map((_, c) => (rowTotals[r] * colTotals[c]) / total));
  for (let r = 0; r < rows.length; r++) {
    for (let c = 0; c < cols; c++) {
      if (!(expected[r][c] > 0)) throw new RangeError('chiSquareIndependence: zero margin');
      statistic += (rows[r][c] - expected[r][c]) ** 2 / expected[r][c];
    }
  }
  const df = (rows.length - 1) * (cols - 1);
  return {
    statistic,
    df,
    pValue: 1 - chiSquareCdf(statistic, df),
    expected,
    cramersV: sqrt(statistic / (total * mathMin(rows.length - 1, cols - 1))),
  };
}

/**
 * One-way ANOVA over independent groups.
 * @param {number[][]} groups
 */
export function oneWayAnova(groups) {
  if (!Array.isArray(groups) || groups.length < 2) {
    throw new TypeError('oneWayAnova: expected at least two groups');
  }
  const samples = groups.map((group, i) => {
    const v = numbers(group, `groups[${i}]`);
    nonEmpty(v);
    return v;
  });
  const all = samples.flat();
  const grand = mean(all);
  let ssb = 0;
  let ssw = 0;
  for (const sample of samples) {
    const m = mean(sample);
    ssb += sample.length * (m - grand) ** 2;
    for (const value of sample) ssw += (value - m) ** 2;
  }
  const dfBetween = samples.length - 1;
  const dfWithin = all.length - samples.length;
  if (dfWithin <= 0) throw new RangeError('oneWayAnova: groups need residual degrees of freedom');
  const f = (ssb / dfBetween) / (ssw / dfWithin);
  return {
    f,
    dfBetween,
    dfWithin,
    pValue: 1 - fCdf(f, dfBetween, dfWithin),
    ssBetween: ssb,
    ssWithin: ssw,
    etaSquared: ssb / (ssb + ssw),
    groupMeans: samples.map(mean),
  };
}

/** @param {number[]} values @param {number} [level] @returns {{lower: number, upper: number, margin: number}} */
export function confidenceIntervalMean(values, level = 0.95) {
  const v = numbers(values);
  if (v.length < 2) throw new RangeError('confidenceIntervalMean: expected at least two values');
  if (!(level > 0 && level < 1)) throw new RangeError('confidenceIntervalMean: level must be in (0, 1)');
  const m = mean(v);
  const se = standardDeviation(v) / sqrt(v.length);
  const critical = studentTQuantile(1 - (1 - level) / 2, v.length - 1);
  const margin = critical * se;
  return { lower: m - margin, upper: m + margin, margin };
}

/** Wilson score interval for a binomial proportion. */
export function proportionConfidenceInterval(successes, trials, level = 0.95) {
  if (!Number.isFinite(successes) || successes < 0) throw new RangeError('proportionConfidenceInterval: successes must be non-negative');
  if (!Number.isInteger(trials) || trials <= 0) throw new RangeError('proportionConfidenceInterval: trials must be a positive integer');
  if (successes > trials) throw new RangeError('proportionConfidenceInterval: successes exceed trials');
  if (!(level > 0 && level < 1)) throw new RangeError('proportionConfidenceInterval: level must be in (0, 1)');
  const z = normalQuantile(1 - (1 - level) / 2);
  const p = successes / trials;
  const z2 = z * z;
  const denominator = 1 + z2 / trials;
  const centre = (p + z2 / (2 * trials)) / denominator;
  const half = (z * sqrt((p * (1 - p)) / trials + z2 / (4 * trials * trials))) / denominator;
  return { lower: mathMax(0, centre - half), upper: mathMin(1, centre + half), centre };
}

/** @param {number[]} a @param {number[]} b @returns {number} */
export function cohensD(a, b) {
  const x = numbers(a, 'a');
  const y = numbers(b, 'b');
  if (x.length < 2 || y.length < 2) throw new RangeError('cohensD: samples need two values each');
  const sp = sqrt(
    ((x.length - 1) * variance(x) + (y.length - 1) * variance(y)) / (x.length + y.length - 2),
  );
  if (sp === 0) return 0;
  return (mean(x) - mean(y)) / sp;
}

/** @param {number[][]} table @returns {number} */
export function cramersV(table) {
  return chiSquareIndependence(table).cramersV;
}

/**
 * Percentile bootstrap confidence interval for the mean.
 * @param {number[]} values
 * @param {{level?: number, samples?: number, seed?: number}} [options]
 */
export function bootstrapMeanCI(values, options = {}) {
  const v = numbers(values);
  nonEmpty(v);
  const level = options.level == null ? 0.95 : finite(options.level, 'level');
  const samples = options.samples == null ? 1000 : positiveInteger(options.samples, 'samples');
  if (!(level > 0 && level < 1)) throw new RangeError('bootstrapMeanCI: level must be in (0, 1)');
  const random = mulberry32(options.seed == null ? 1 : options.seed);
  const means = new Array(samples);
  const draw = new Array(v.length);
  for (let s = 0; s < samples; s++) {
    for (let i = 0; i < v.length; i++) draw[i] = v[floor(random() * v.length)];
    means[s] = mean(draw);
  }
  means.sort((x, y) => x - y);
  return {
    lower: quantile(means, (1 - level) / 2),
    upper: quantile(means, 1 - (1 - level) / 2),
    mean: mean(means),
  };
}

/* ---------------------------------------------------------------------------
 * Regression
 * ------------------------------------------------------------------------- */

/** @param {number[][]} matrix @param {number[]} vector @returns {number[]} */
function solve(matrix, vector) {
  const n = matrix.length;
  const a = matrix.map((row, i) => [...numbers(row, `matrix[${i}]`), finite(vector[i], `vector[${i}]`)]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let row = col + 1; row < n; row++) {
      if (abs(a[row][col]) > abs(a[pivot][col])) pivot = row;
    }
    if (abs(a[pivot][col]) < 1e-12) throw new Error('regression: singular normal equations');
    if (pivot !== col) {
      const tmp = a[pivot];
      a[pivot] = a[col];
      a[col] = tmp;
    }
    const diagonal = a[col][col];
    for (let j = col; j <= n; j++) a[col][j] /= diagonal;
    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = a[row][col];
      if (factor === 0) continue;
      for (let j = col; j <= n; j++) a[row][j] -= factor * a[col][j];
    }
  }
  return a.map((row) => row[n]);
}

/** @param {number[][]} matrix @returns {number[][]} */
function invert(matrix) {
  const n = matrix.length;
  const augmented = matrix.map((row, i) => [
    ...row.map((value, j) => finite(value, `matrix[${i}][${j}]`)),
    ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)),
  ]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let row = col + 1; row < n; row++) {
      if (abs(augmented[row][col]) > abs(augmented[pivot][col])) pivot = row;
    }
    if (abs(augmented[pivot][col]) < 1e-12) throw new Error('regression: singular matrix');
    if (pivot !== col) {
      const tmp = augmented[pivot];
      augmented[pivot] = augmented[col];
      augmented[col] = tmp;
    }
    const diagonal = augmented[col][col];
    for (let j = 0; j < 2 * n; j++) augmented[col][j] /= diagonal;
    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = augmented[row][col];
      if (factor === 0) continue;
      for (let j = 0; j < 2 * n; j++) augmented[row][j] -= factor * augmented[col][j];
    }
  }
  return augmented.map((row) => row.slice(n));
}

/**
 * Simple least-squares line fit.
 * @param {number[]} x
 * @param {number[]} y
 */
export function linearRegression(x, y) {
  const xs = numbers(x, 'x');
  const ys = numbers(y, 'y');
  if (xs.length !== ys.length) throw new RangeError('linearRegression: x and y differ in length');
  if (xs.length < 2) throw new RangeError('linearRegression: expected at least two points');
  const mx = mean(xs);
  const my = mean(ys);
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let i = 0; i < xs.length; i++) {
    sxx += (xs[i] - mx) ** 2;
    sxy += (xs[i] - mx) * (ys[i] - my);
    syy += (ys[i] - my) ** 2;
  }
  if (sxx === 0) throw new RangeError('linearRegression: x has zero variance');
  const slope = sxy / sxx;
  const intercept = my - slope * mx;
  const df = xs.length - 2;
  const residuals = ys.map((value, i) => value - (intercept + slope * xs[i]));
  const sse = sum(residuals.map((r) => r * r));
  const sst = syy;
  const rSquared = sst === 0 ? 1 : 1 - sse / sst;
  const standardError = df > 0 ? sqrt(sse / df) : 0;
  const slopeStandardError = sxx > 0 ? standardError / sqrt(sxx) : 0;
  const t = slopeStandardError === 0 ? 0 : slope / slopeStandardError;
  return {
    slope,
    intercept,
    r: sign(slope) * sqrt(mathMax(0, rSquared)),
    rSquared,
    standardError,
    slopeStandardError,
    t,
    pValue: df > 0 ? 2 * (1 - studentTCdf(abs(t), df)) : NaN,
    residuals,
    predict: (value) => intercept + slope * finite(value, 'value'),
  };
}

/**
 * Ordinary least squares with an added intercept column.
 * @param {number[][]} X samples × features
 * @param {number[]} y
 */
export function ols(X, y) {
  if (!Array.isArray(X) || X.length === 0) throw new TypeError('ols: expected a non-empty sample matrix');
  const ys = numbers(y, 'y');
  const n = X.length;
  const p = X[0].length;
  if (n !== ys.length) throw new RangeError('ols: X and y differ in row count');
  if (n <= p + 1) throw new RangeError('ols: need more rows than parameters');
  const design = X.map((row, i) => {
    const values = numbers(row, `X[${i}]`);
    if (values.length !== p) throw new RangeError('ols: ragged feature rows');
    return [1, ...values];
  });
  const xtx = Array.from({ length: p + 1 }, () => new Array(p + 1).fill(0));
  const xty = new Array(p + 1).fill(0);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= p; j++) {
      xty[j] += design[i][j] * ys[i];
      for (let k = 0; k <= p; k++) xtx[j][k] += design[i][j] * design[i][k];
    }
  }
  const coefficients = solve(xtx, xty);
  const inverse = invert(xtx);
  const fitted = design.map((row) => row.reduce((total, value, j) => total + value * coefficients[j], 0));
  const residuals = ys.map((value, i) => value - fitted[i]);
  const sse = sum(residuals.map((r) => r * r));
  const my = mean(ys);
  const sst = sum(ys.map((value) => (value - my) ** 2));
  const df = n - p - 1;
  const sigma2 = sse / df;
  const standardErrors = coefficients.map((_, j) => sqrt(sigma2 * inverse[j][j]));
  const tStats = coefficients.map((value, j) => (standardErrors[j] === 0 ? 0 : value / standardErrors[j]));
  const pValues = tStats.map((t) => 2 * (1 - studentTCdf(abs(t), df)));
  const rSquared = sst === 0 ? 1 : 1 - sse / sst;
  const fStatistic = p === 0 ? 0 : (rSquared / p) / ((1 - rSquared) / df);
  return {
    coefficients,
    intercept: coefficients[0],
    standardErrors,
    tStats,
    pValues,
    rSquared,
    adjustedRSquared: 1 - (1 - rSquared) * ((n - 1) / df),
    fStatistic,
    fPValue: p === 0 ? NaN : 1 - fCdf(fStatistic, p, df),
    residuals,
    fitted,
    sigma2,
    predict: (row) => {
      const values = numbers(row, 'row');
      if (values.length !== p) throw new RangeError('ols.predict: feature count mismatch');
      return coefficients[0] + values.reduce((total, value, j) => total + value * coefficients[j + 1], 0);
    },
  };
}

/**
 * Ridge regression (intercept unpenalised).
 * @param {number[][]} X
 * @param {number[]} y
 * @param {number} lambda
 */
export function ridgeRegression(X, y, lambda = 1) {
  if (!Array.isArray(X) || X.length === 0) throw new TypeError('ridgeRegression: expected a non-empty sample matrix');
  const ys = numbers(y, 'y');
  const n = X.length;
  const p = X[0].length;
  if (n !== ys.length) throw new RangeError('ridgeRegression: X and y differ in row count');
  if (!(lambda >= 0)) throw new RangeError('ridgeRegression: lambda must be non-negative');
  const design = X.map((row, i) => {
    const values = numbers(row, `X[${i}]`);
    if (values.length !== p) throw new RangeError('ridgeRegression: ragged feature rows');
    return [1, ...values];
  });
  const xtx = Array.from({ length: p + 1 }, () => new Array(p + 1).fill(0));
  const xty = new Array(p + 1).fill(0);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= p; j++) {
      xty[j] += design[i][j] * ys[i];
      for (let k = 0; k <= p; k++) xtx[j][k] += design[i][j] * design[i][k];
    }
  }
  for (let j = 1; j <= p; j++) xtx[j][j] += lambda;
  const coefficients = solve(xtx, xty);
  return {
    coefficients,
    intercept: coefficients[0],
    predict: (row) => {
      const values = numbers(row, 'row');
      if (values.length !== p) throw new RangeError('ridgeRegression.predict: feature count mismatch');
      return coefficients[0] + values.reduce((total, value, j) => total + value * coefficients[j + 1], 0);
    },
  };
}

/**
 * Logistic regression fitted by Newton–Raphson (IRLS) with optional L2.
 * Labels must be 0 or 1.
 * @param {number[][]} X
 * @param {number[]} y
 * @param {{lambda?: number, maxIterations?: number, tolerance?: number}} [options]
 */
export function logisticRegression(X, y, options = {}) {
  if (!Array.isArray(X) || X.length === 0) throw new TypeError('logisticRegression: expected a non-empty sample matrix');
  const ys = numbers(y, 'y');
  const n = X.length;
  const p = X[0].length;
  if (n !== ys.length) throw new RangeError('logisticRegression: X and y differ in row count');
  for (const value of ys) {
    if (value !== 0 && value !== 1) throw new RangeError('logisticRegression: labels must be 0 or 1');
  }
  const lambda = options.lambda == null ? 0 : finite(options.lambda, 'lambda');
  const maxIterations = options.maxIterations == null ? 100 : positiveInteger(options.maxIterations, 'maxIterations');
  const tolerance = options.tolerance == null ? 1e-8 : finite(options.tolerance, 'tolerance');
  if (!(lambda >= 0)) throw new RangeError('logisticRegression: lambda must be non-negative');
  const design = X.map((row, i) => {
    const values = numbers(row, `X[${i}]`);
    if (values.length !== p) throw new RangeError('logisticRegression: ragged feature rows');
    return [1, ...values];
  });
  let beta = new Array(p + 1).fill(0);
  let iterations = 0;
  let converged = false;
  for (; iterations < maxIterations; iterations++) {
    const probabilities = design.map((row) => {
      const z = row.reduce((total, value, j) => total + value * beta[j], 0);
      return 1 / (1 + exp(-z));
    });
    const gradient = new Array(p + 1).fill(0);
    const hessian = Array.from({ length: p + 1 }, () => new Array(p + 1).fill(0));
    for (let i = 0; i < n; i++) {
      const weight = mathMax(probabilities[i] * (1 - probabilities[i]), 1e-12);
      const error = ys[i] - probabilities[i];
      for (let j = 0; j <= p; j++) {
        gradient[j] += design[i][j] * error;
        for (let k = 0; k <= p; k++) hessian[j][k] += design[i][j] * weight * design[i][k];
      }
    }
    for (let j = 1; j <= p; j++) {
      gradient[j] -= lambda * beta[j];
      hessian[j][j] += lambda;
    }
    const step = solve(hessian, gradient);
    let maxStep = 0;
    for (let j = 0; j <= p; j++) {
      beta[j] += step[j];
      maxStep = mathMax(maxStep, abs(step[j]));
    }
    if (maxStep < tolerance) {
      converged = true;
      iterations++;
      break;
    }
  }
  const predict = (row) => {
    const values = numbers(row, 'row');
    if (values.length !== p) throw new RangeError('logisticRegression.predict: feature count mismatch');
    const z = values.reduce((total, value, j) => total + value * beta[j + 1], beta[0]);
    return 1 / (1 + exp(-z));
  };
  return {
    coefficients: beta,
    intercept: beta[0],
    iterations,
    converged,
    predict,
    classify: (row, threshold = 0.5) => (predict(row) >= threshold ? 1 : 0),
  };
}

/** @param {number[]} residuals @returns {number} */
export function durbinWatson(residuals) {
  const r = numbers(residuals, 'residuals');
  if (r.length < 2) throw new RangeError('durbinWatson: expected at least two residuals');
  let numerator = 0;
  let denominator = 0;
  for (let i = 0; i < r.length; i++) {
    denominator += r[i] * r[i];
    if (i > 0) numerator += (r[i] - r[i - 1]) ** 2;
  }
  return denominator === 0 ? 2 : numerator / denominator;
}

/* ---------------------------------------------------------------------------
 * Time series and forecasting
 * ------------------------------------------------------------------------- */

/**
 * Trailing simple moving average.
 * @param {number[]} values
 * @param {number} window
 * @returns {number[]} length values.length - window + 1
 */
export function movingAverage(values, window) {
  const v = numbers(values);
  positiveInteger(window, 'window');
  if (window > v.length) throw new RangeError('movingAverage: window exceeds series length');
  const out = [];
  let total = 0;
  for (let i = 0; i < v.length; i++) {
    total += v[i];
    if (i >= window) total -= v[i - window];
    if (i >= window - 1) out.push(total / window);
  }
  return out;
}

/**
 * Simple exponential smoothing with optional grid search for alpha.
 * @param {number[]} values
 * @param {{alpha?: number}} [options]
 */
export function exponentialSmoothing(values, options = {}) {
  const v = numbers(values);
  nonEmpty(v);
  const alpha = options.alpha == null ? null : finite(options.alpha, 'alpha');
  if (alpha != null && !(alpha > 0 && alpha <= 1)) {
    throw new RangeError('exponentialSmoothing: alpha must be in (0, 1]');
  }
  const run = (a) => {
    const fitted = new Array(v.length);
    let level = v[0];
    fitted[0] = level;
    let sse = 0;
    for (let t = 1; t < v.length; t++) {
      fitted[t] = level;
      sse += (v[t] - level) ** 2;
      level = a * v[t] + (1 - a) * level;
    }
    return { level, fitted, sse, alpha: a };
  };
  if (alpha != null) {
    const result = run(alpha);
    return { ...result, forecast: () => result.level };
  }
  let best = null;
  for (let i = 1; i <= 99; i++) {
    const candidate = run(i / 100);
    if (!best || candidate.sse < best.sse) best = candidate;
  }
  return { ...best, forecast: (h = 1) => best.level };
}

/**
 * Holt's linear trend exponential smoothing.
 * @param {number[]} values
 * @param {{alpha?: number, beta?: number}} [options]
 */
export function holtLinear(values, options = {}) {
  const v = numbers(values);
  if (v.length < 3) throw new RangeError('holtLinear: expected at least three values');
  const alpha = options.alpha == null ? null : finite(options.alpha, 'alpha');
  const beta = options.beta == null ? null : finite(options.beta, 'beta');
  for (const [name, value] of [['alpha', alpha], ['beta', beta]]) {
    if (value != null && !(value > 0 && value <= 1)) {
      throw new RangeError(`holtLinear: ${name} must be in (0, 1]`);
    }
  }
  const run = (a, b) => {
    let level = v[0];
    let trend = v[1] - v[0];
    const fitted = new Array(v.length).fill(NaN);
    let sse = 0;
    for (let t = 1; t < v.length; t++) {
      const forecastLevel = level + trend;
      fitted[t] = forecastLevel;
      sse += (v[t] - forecastLevel) ** 2;
      const nextLevel = a * v[t] + (1 - a) * forecastLevel;
      trend = b * (nextLevel - level) + (1 - b) * trend;
      level = nextLevel;
    }
    return { level, trend, fitted, sse, alpha: a, beta: b };
  };
  if (alpha != null && beta != null) {
    const result = run(alpha, beta);
    return { ...result, forecast: (h = 1) => result.level + h * result.trend };
  }
  let best = null;
  for (let i = 1; i <= 19; i++) {
    for (let j = 1; j <= 19; j++) {
      const candidate = run(i / 20, j / 20);
      if (!best || candidate.sse < best.sse) best = candidate;
    }
  }
  return { ...best, forecast: (h = 1) => best.level + h * best.trend };
}

/**
 * Holt–Winters seasonal smoothing (additive or multiplicative).
 * @param {number[]} values
 * @param {{period: number, alpha?: number, beta?: number, gamma?: number,
 *          seasonal?: 'additive'|'multiplicative'}} options
 */
export function holtWinters(values, options = {}) {
  const v = numbers(values);
  const period = positiveInteger(options.period, 'period');
  if (v.length < 2 * period) {
    throw new RangeError('holtWinters: expected at least two full seasons');
  }
  const seasonal = options.seasonal == null ? 'additive' : String(options.seasonal);
  if (seasonal !== 'additive' && seasonal !== 'multiplicative') {
    throw new RangeError("holtWinters: seasonal must be 'additive' or 'multiplicative'");
  }
  if (seasonal === 'multiplicative' && v.some((value) => value <= 0)) {
    throw new RangeError('holtWinters: multiplicative seasonality needs positive values');
  }
  const given = [options.alpha, options.beta, options.gamma].map((value, i) => {
    if (value == null) return null;
    const name = ['alpha', 'beta', 'gamma'][i];
    const number = finite(value, name);
    if (!(number > 0 && number < 1)) throw new RangeError(`holtWinters: ${name} must be in (0, 1)`);
    return number;
  });
  const run = (a, b, g) => {
    const first = v.slice(0, period);
    const second = v.slice(period, 2 * period);
    let level = mean(first);
    let trend = (mean(second) - level) / period;
    const seasons = new Array(period);
    for (let i = 0; i < period; i++) {
      seasons[i] = seasonal === 'additive' ? first[i] - level : first[i] / level;
    }
    const fitted = new Array(v.length).fill(NaN);
    let sse = 0;
    for (let t = 0; t < v.length; t++) {
      const index = t % period;
      const forecastValue = seasonal === 'additive'
        ? level + trend + seasons[index]
        : (level + trend) * seasons[index];
      if (t >= period) {
        fitted[t] = forecastValue;
        sse += (v[t] - forecastValue) ** 2;
      }
      const nextLevel = seasonal === 'additive'
        ? a * (v[t] - seasons[index]) + (1 - a) * (level + trend)
        : a * (v[t] / seasons[index]) + (1 - a) * (level + trend);
      const nextSeason = seasonal === 'additive'
        ? g * (v[t] - nextLevel) + (1 - g) * seasons[index]
        : g * (v[t] / nextLevel) + (1 - g) * seasons[index];
      trend = b * (nextLevel - level) + (1 - b) * trend;
      level = nextLevel;
      seasons[index] = nextSeason;
    }
    return { level, trend, seasons, fitted, sse, alpha: a, beta: b, gamma: g };
  };
  let result;
  if (given.every((value) => value != null)) {
    result = run(given[0], given[1], given[2]);
  } else {
    result = null;
    for (const a of [0.1, 0.3, 0.5, 0.7, 0.9]) {
      for (const b of [0.05, 0.2, 0.4]) {
        for (const g of [0.1, 0.3, 0.5]) {
          const candidate = run(a, b, g);
          if (!result || candidate.sse < result.sse) result = candidate;
        }
      }
    }
  }
  const forecast = (h = 1) => {
    if (!Number.isInteger(h) || h <= 0) throw new RangeError('holtWinters.forecast: h must be a positive integer');
    const index = (v.length + h - 1) % period;
    return seasonal === 'additive'
      ? result.level + h * result.trend + result.seasons[index]
      : (result.level + h * result.trend) * result.seasons[index];
  };
  return { ...result, period, seasonal, forecast };
}

/**
 * Autocorrelation for lags 0..maxLag.
 * @param {number[]} values
 * @param {number} [maxLag]
 */
export function acf(values, maxLag) {
  const v = numbers(values);
  nonEmpty(v);
  const lags = maxLag == null ? mathMin(20, v.length - 1) : floor(finite(maxLag, 'maxLag'));
  if (lags < 0 || lags >= v.length) throw new RangeError('acf: maxLag must be in [0, values.length)');
  const mu = mean(v);
  let denominator = 0;
  for (const value of v) denominator += (value - mu) ** 2;
  if (denominator === 0) throw new RangeError('acf: series has zero variance');
  const out = new Array(lags + 1);
  for (let lag = 0; lag <= lags; lag++) {
    let total = 0;
    for (let t = lag; t < v.length; t++) total += (v[t] - mu) * (v[t - lag] - mu);
    out[lag] = total / denominator;
  }
  return { values: out, confidenceBand: 1.96 / sqrt(v.length) };
}

/**
 * Partial autocorrelation via the Durbin–Levinson recursion.
 * @param {number[]} values
 * @param {number} [maxLag]
 */
export function pacf(values, maxLag) {
  const { values: rho } = acf(values, maxLag);
  const p = rho.length - 1;
  const out = new Array(p + 1).fill(0);
  out[0] = 1;
  let phi = [1];
  let error = rho[0];
  for (let k = 1; k <= p; k++) {
    let numerator = rho[k];
    for (let j = 1; j < k; j++) numerator -= phi[j] * rho[k - j];
    const reflection = numerator / error;
    out[k] = reflection;
    const next = phi.slice();
    next[k] = reflection;
    for (let j = 1; j < k; j++) next[j] = phi[j] - reflection * phi[k - j];
    phi = next;
    error *= 1 - reflection * reflection;
  }
  return { values: out, confidenceBand: 1.96 / sqrt(acf(values, 0).values.length ? values.length : 1) };
}

/**
 * Cross-correlation for lags -maxLag..maxLag (positive lag shifts b back).
 * @param {number[]} a
 * @param {number[]} b
 * @param {number} [maxLag]
 */
export function crossCorrelation(a, b, maxLag = 10) {
  const x = numbers(a, 'a');
  const y = numbers(b, 'b');
  if (x.length !== y.length) throw new RangeError('crossCorrelation: series differ in length');
  const lags = positiveInteger(maxLag, 'maxLag');
  const out = new Array(2 * lags + 1);
  for (let lag = -lags; lag <= lags; lag++) {
    const xs = [];
    const ys = [];
    for (let i = 0; i < x.length; i++) {
      const j = i - lag;
      if (j >= 0 && j < y.length) {
        xs.push(x[i]);
        ys.push(y[j]);
      }
    }
    out[lag + lags] = xs.length >= 3 ? pearson(xs, ys) : 0;
  }
  return { lags: Array.from({ length: 2 * lags + 1 }, (_, i) => i - lags), values: out };
}

/** @param {number[]} values @param {number} [order] @param {number} [lag] @returns {number[]} */
export function diff(values, order = 1, lag = 1) {
  let v = numbers(values);
  positiveInteger(order, 'order');
  positiveInteger(lag, 'lag');
  for (let i = 0; i < order; i++) {
    if (v.length <= lag) throw new RangeError('diff: series too short');
    const next = new Array(v.length - lag);
    for (let j = lag; j < v.length; j++) next[j - lag] = v[j] - v[j - lag];
    v = next;
  }
  return v;
}

/** @param {number[]} values differenced series @param {number[]} initial leading values @param {number} [lag] @returns {number[]} */
export function undiff(values, initial, lag = 1) {
  const v = numbers(values);
  const seed = numbers(initial, 'initial');
  positiveInteger(lag, 'lag');
  if (seed.length < lag) throw new RangeError('undiff: initial values shorter than lag');
  const out = seed.slice();
  for (let i = 0; i < v.length; i++) out.push(v[i] + out[out.length - lag]);
  return out;
}

/**
 * Fit an AR(p) model by the Yule–Walker equations.
 * @param {number[]} values
 * @param {number} order
 */
export function arFit(values, order) {
  const v = numbers(values);
  const p = positiveInteger(order, 'order');
  if (v.length <= p + 1) throw new RangeError('arFit: series too short for the requested order');
  const { values: rho } = acf(v, p);
  let phi = [1];
  let error = rho[0];
  for (let k = 1; k <= p; k++) {
    let numerator = rho[k];
    for (let j = 1; j < k; j++) numerator -= phi[j] * rho[k - j];
    const reflection = numerator / error;
    const next = phi.slice();
    next[k] = reflection;
    for (let j = 1; j < k; j++) next[j] = phi[j] - reflection * phi[k - j];
    phi = next;
    error *= 1 - reflection * reflection;
  }
  const coefficients = phi.slice(1);
  const mu = mean(v);
  const intercept = mu * (1 - sum(coefficients));
  const fitted = new Array(v.length).fill(NaN);
  const residuals = [];
  for (let t = p; t < v.length; t++) {
    let prediction = intercept;
    for (let j = 1; j <= p; j++) prediction += coefficients[j - 1] * v[t - j];
    fitted[t] = prediction;
    residuals.push(v[t] - prediction);
  }
  return { coefficients, intercept, order: p, mean: mu, sigma2: error, fitted, residuals };
}

/**
 * Forecast from an AR model.
 * @param {{coefficients: number[], intercept: number}} model
 * @param {number[]} history observed values (most recent last)
 * @param {number} [steps]
 */
export function arForecast(model, history, steps = 1) {
  if (!model || !Array.isArray(model.coefficients)) throw new TypeError('arForecast: expected a model from arFit');
  const h = positiveInteger(steps, 'steps');
  const values = numbers(history, 'history');
  if (values.length < model.coefficients.length) {
    throw new RangeError('arForecast: history shorter than model order');
  }
  const out = [];
  for (let s = 0; s < h; s++) {
    let prediction = model.intercept;
    for (let j = 1; j <= model.coefficients.length; j++) {
      const index = values.length - j;
      const value = index >= 0 ? values[index] : out[out.length + index];
      prediction += model.coefficients[j - 1] * value;
    }
    out.push(prediction);
    values.push(prediction);
  }
  return out;
}

/**
 * Forecast error metrics.
 * @param {number[]} actual
 * @param {number[]} predicted
 */
export function forecastMetrics(actual, predicted) {
  const a = numbers(actual, 'actual');
  const p = numbers(predicted, 'predicted');
  if (a.length !== p.length) throw new RangeError('forecastMetrics: series differ in length');
  nonEmpty(a);
  let mae = 0;
  let mse = 0;
  let mapeSum = 0;
  let mapeCount = 0;
  let smapeSum = 0;
  let smapeCount = 0;
  for (let i = 0; i < a.length; i++) {
    const error = a[i] - p[i];
    mae += abs(error);
    mse += error * error;
    if (a[i] !== 0) {
      mapeSum += abs(error / a[i]);
      mapeCount++;
    }
    const scale = (abs(a[i]) + abs(p[i])) / 2;
    if (scale > 0) {
      smapeSum += abs(error) / scale;
      smapeCount++;
    }
  }
  mae /= a.length;
  mse /= a.length;
  const mu = mean(a);
  let sst = 0;
  let sse = 0;
  for (let i = 0; i < a.length; i++) {
    sst += (a[i] - mu) ** 2;
    sse += (a[i] - p[i]) ** 2;
  }
  return {
    mae,
    mse,
    rmse: sqrt(mse),
    mape: mapeCount ? (mapeSum / mapeCount) * 100 : NaN,
    smape: smapeCount ? (smapeSum / smapeCount) * 100 : NaN,
    r2: sst === 0 ? (sse === 0 ? 1 : 0) : 1 - sse / sst,
  };
}

/** @param {number[]} values @param {number} [steps] @returns {number[]} */
export function naiveForecast(values, steps = 1) {
  const v = numbers(values);
  nonEmpty(v);
  const h = positiveInteger(steps, 'steps');
  return new Array(h).fill(v[v.length - 1]);
}

/**
 * Seasonal naive forecast: repeat the last observed season.
 * @param {number[]} values
 * @param {number} period
 * @param {number} [steps]
 */
export function seasonalNaiveForecast(values, period, steps = 1) {
  const v = numbers(values);
  const m = positiveInteger(period, 'period');
  const h = positiveInteger(steps, 'steps');
  if (v.length < m) throw new RangeError('seasonalNaiveForecast: series shorter than one season');
  const out = new Array(h);
  for (let i = 0; i < h; i++) out[i] = v[v.length - m + (i % m)];
  return out;
}

/**
 * Scalar Kalman filter over a random-walk state.
 * @param {number[]} observations
 * @param {{processVariance?: number, measurementVariance?: number,
 *          initialEstimate?: number, initialError?: number}} [options]
 */
export function kalmanFilter1d(observations, options = {}) {
  const z = numbers(observations, 'observations');
  nonEmpty(z);
  const q = options.processVariance == null ? 1e-5 : finite(options.processVariance, 'processVariance');
  const r = options.measurementVariance == null ? 1e-2 : finite(options.measurementVariance, 'measurementVariance');
  if (!(q >= 0) || !(r > 0)) throw new RangeError('kalmanFilter1d: variances must be non-negative and positive');
  let estimate = options.initialEstimate == null ? z[0] : finite(options.initialEstimate, 'initialEstimate');
  let error = options.initialError == null ? 1 : finite(options.initialError, 'initialError');
  if (!(error > 0)) throw new RangeError('kalmanFilter1d: initialError must be positive');
  const estimates = new Array(z.length);
  const variances = new Array(z.length);
  const gains = new Array(z.length);
  let logLikelihood = 0;
  for (let i = 0; i < z.length; i++) {
    const priorError = error + q;
    const gain = priorError / (priorError + r);
    const innovation = z[i] - estimate;
    const innovationVariance = priorError + r;
    logLikelihood += -0.5 * (log(2 * PI * innovationVariance) + (innovation * innovation) / innovationVariance);
    estimate += gain * innovation;
    error = (1 - gain) * priorError;
    estimates[i] = estimate;
    variances[i] = error;
    gains[i] = gain;
  }
  return { estimates, variances, gains, logLikelihood };
}

/**
 * Draw normal samples with a seeded Box–Muller transform.
 * @param {number} count
 * @param {number} [mu]
 * @param {number} [sigma]
 * @param {number} [seed]
 * @returns {number[]}
 */
export function sampleNormal(count, mu = 0, sigma = 1, seed = 1) {
  const n = positiveInteger(count, 'count');
  finite(mu, 'mu');
  if (!(sigma > 0)) throw new RangeError('sampleNormal: sigma must be positive');
  const random = mulberry32(seed);
  const out = new Array(n);
  for (let i = 0; i < n; i += 2) {
    let u = random();
    let v = random();
    if (u === 0) u = Number.EPSILON;
    const radius = sqrt(-2 * log(u));
    out[i] = mu + sigma * radius * cos(2 * PI * v);
    if (i + 1 < n) out[i + 1] = mu + sigma * radius * sin(2 * PI * v);
  }
  return out;
}

/**
 * Return a seeded Fisher–Yates shuffle copy.
 * @param {number[]} values
 * @param {number} [seed]
 * @returns {number[]}
 */
export function shuffle(values, seed = 1) {
  const v = numbers(values);
  const random = mulberry32(seed);
  const out = v.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = floor(random() * (i + 1));
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}
