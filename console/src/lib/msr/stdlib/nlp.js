/**
 * Language-processing utilities for the portable standard library.
 *
 * The module is deterministic and dependency-free: tokenisation, stemming,
 * vector-space models, ranking, fuzzy matching, sentiment, readability and
 * near-duplicate detection all run on plain strings and Maps. Curated data
 * (stopwords, sentiment lexicon, language samples) lives in compact tables
 * below; the language profiles are small demonstration profiles, not a
 * production language identifier.
 *
 * Conventions: functions accept strings unless their name says `tokens` or
 * `words`; `tokenizeWords` lowercases by default. Numbers, punctuation and
 * Unicode letters are handled through property escapes. Empty mandatory input
 * throws instead of returning a silent zero.
 */

import {
  abs, exp, floor, imul, log, max as mathMax, min as mathMin, sqrt,
} from './libm.js';

/** @param {unknown} text @param {string} [name] @returns {string} */
function stringOf(text, name = 'text') {
  if (typeof text !== 'string') throw new TypeError(`${name}: expected a string`);
  return text;
}

/** @param {unknown} value @param {string} name @returns {number} */
function positiveInteger(value, name) {
  if (!Number.isInteger(value) || value <= 0) throw new RangeError(`${name}: expected a positive integer`);
  return value;
}

/** @param {unknown} value @param {string} name @returns {string} */
function nonEmptyString(value, name) {
  const text = stringOf(value, name);
  if (text.trim() === '') throw new RangeError(`${name}: expected non-empty text`);
  return text;
}

/** @param {unknown} inputs @param {string} name @returns {string[]} */
function stringArray(inputs, name) {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new TypeError(`${name}: expected a non-empty array`);
  }
  return inputs.map((value, i) => stringOf(value, `${name}[${i}]`));
}

/**
 * Lowercase, optionally strip diacritics and punctuation, collapse whitespace.
 * @param {string} text
 * @param {{lowercase?: boolean, stripAccents?: boolean, keepPunctuation?: boolean}} [options]
 * @returns {string}
 */
export function normalizeText(text, options = {}) {
  let out = stringOf(text);
  if (options.stripAccents !== false) out = out.normalize('NFD').replace(/\p{M}/gu, '');
  if (options.lowercase !== false) out = out.toLowerCase();
  if (!options.keepPunctuation) out = out.replace(/[^\p{L}\p{N}\s']/gu, ' ');
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Word tokens; internal apostrophes are preserved.
 * @param {string} text
 * @param {{lowercase?: boolean}} [options]
 * @returns {string[]}
 */
export function tokenizeWords(text, options = {}) {
  const input = stringOf(text);
  const pattern = /[\p{L}\p{N}]+(?:['\u2019][\p{L}\p{N}]+)*/gu;
  const out = [];
  let match;
  while ((match = pattern.exec(input)) !== null) {
    let word = match[0].replace(/\u2019/g, "'");
    if (options.lowercase !== false) word = word.toLowerCase();
    out.push(word);
  }
  return out;
}

const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'vs', 'etc', 'e.g', 'i.e',
  'fig', 'no', 'inc', 'ltd', 'co', 'corp', 'dept', 'univ', 'gen', 'col', 'capt',
  'lt', 'sgt', 'rev', 'hon', 'pres', 'gov', 'sen', 'rep', 'jan', 'feb', 'mar',
  'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec', 'am', 'pm',
  'approx', 'est', 'min', 'max', 'al', 'cf', 'ibid', 'et', 'vol', 'pp', 'p',
]);

/** @param {string} text @param {number} periodIndex @returns {boolean} */
function isAbbreviation(text, periodIndex) {
  let start = periodIndex - 1;
  while (start >= 0 && /[A-Za-z.]/.test(text[start])) start--;
  const word = text.slice(start + 1, periodIndex).replace(/\./g, '').toLowerCase();
  if (word.length === 0) return false;
  return ABBREVIATIONS.has(word) || (word.length === 1 && /[A-Za-z]/.test(word));
}

/**
 * Split text into sentences, protecting common abbreviations and decimals.
 * @param {string} text
 * @returns {string[]}
 */
export function tokenizeSentences(text) {
  const input = stringOf(text).trim();
  if (input === '') return [];
  const out = [];
  let start = 0;
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch === '.' || ch === '!' || ch === '?') {
      let end = i;
      while (end < input.length && '.!?'.includes(input[end])) end++;
      const atEnd = end >= input.length;
      const boundary = atEnd || /\s/.test(input[end]);
      if (!boundary) {
        i = end;
        continue;
      }
      if (ch === '.' && isAbbreviation(input, i)) {
        i = end;
        continue;
      }
      const sentence = input.slice(start, end).trim();
      if (sentence !== '') out.push(sentence);
      start = end;
      while (start < input.length && /\s/.test(input[start])) start++;
      i = start;
      continue;
    }
    i++;
  }
  if (start < input.length) {
    const tail = input.slice(start).trim();
    if (tail !== '') out.push(tail);
  }
  return out;
}

/** @param {string} text @returns {string[]} */
export function splitParagraphs(text) {
  return stringOf(text).split(/\n\s*\n/).map((part) => part.trim()).filter((part) => part !== '');
}

/**
 * Heuristic English syllable count (vowel groups, silent final e, `le` rule).
 * @param {string} word
 * @returns {number}
 */
export function countSyllables(word) {
  const text = stringOf(word, 'word').toLowerCase().replace(/[^a-z]/g, '');
  if (text.length === 0) throw new RangeError('countSyllables: expected letters');
  if (text.length <= 3) return 1;
  let core = text;
  if (core.endsWith('e') && !core.endsWith('le') && !core.endsWith('ee') && !core.endsWith('ie')) {
    core = core.slice(0, -1);
  }
  const groups = core.match(/[aeiouy]+/g);
  return mathMax(1, groups ? groups.length : 1);
}

/**
 * Word frequencies, most frequent first, ties alphabetical.
 * @param {string[]} tokens
 * @returns {Array<{word: string, count: number}>}
 */
export function wordFreq(tokens) {
  if (!Array.isArray(tokens)) throw new TypeError('wordFreq: expected tokens');
  const counts = new Map();
  for (const token of tokens) {
    const word = stringOf(token, 'token');
    counts.set(word, (counts.get(word) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([word, count]) => ({ word, count }))
    .sort((a, b) => b.count - a.count || (a.word < b.word ? -1 : a.word > b.word ? 1 : 0));
}

/**
 * Character n-grams over normalised text (spaces retained).
 * @param {string} text
 * @param {number} n
 * @param {{lowercase?: boolean}} [options]
 * @returns {string[]}
 */
export function charNgrams(text, n, options = {}) {
  positiveInteger(n, 'n');
  let input = stringOf(text);
  if (options.lowercase !== false) input = input.toLowerCase();
  input = input.replace(/\s+/g, ' ').trim();
  if (input.length < n) return [];
  const out = new Array(input.length - n + 1);
  for (let i = 0; i < out.length; i++) out[i] = input.slice(i, i + n);
  return out;
}

/**
 * Word n-gram phrases joined with single spaces.
 * @param {string[]} tokens
 * @param {number} n
 * @returns {string[]}
 */
export function wordNgrams(tokens, n) {
  if (!Array.isArray(tokens)) throw new TypeError('wordNgrams: expected tokens');
  positiveInteger(n, 'n');
  if (tokens.length < n) return [];
  const out = new Array(tokens.length - n + 1);
  for (let i = 0; i < out.length; i++) out[i] = tokens.slice(i, i + n).join(' ');
  return out;
}

/* ---------------------------------------------------------------------------
 * Porter stemmer (Porter, 1980)
 * ------------------------------------------------------------------------- */

/** @param {string} text @param {number} i @returns {boolean} */
function isConsonant(text, i) {
  const ch = text[i];
  if (ch === 'a' || ch === 'e' || ch === 'i' || ch === 'o' || ch === 'u') return false;
  if (ch === 'y') return i === 0 ? true : !isConsonant(text, i - 1);
  return true;
}

/** @param {string} text @returns {number} */
function measure(text) {
  const n = text.length;
  let i = 0;
  while (i < n && isConsonant(text, i)) i++;
  let count = 0;
  while (i < n) {
    while (i < n && !isConsonant(text, i)) i++;
    if (i >= n) break;
    count++;
    while (i < n && isConsonant(text, i)) i++;
  }
  return count;
}

/** @param {string} text @returns {boolean} */
function hasVowel(text) {
  for (let i = 0; i < text.length; i++) if (!isConsonant(text, i)) return true;
  return false;
}

/** @param {string} text @returns {boolean} */
function endsCvc(text) {
  const n = text.length;
  if (n < 3) return false;
  if (!isConsonant(text, n - 3) || isConsonant(text, n - 2) || !isConsonant(text, n - 1)) return false;
  const last = text[n - 1];
  return last !== 'w' && last !== 'x' && last !== 'y';
}

const STEP2 = [
  ['ational', 'ate'], ['tional', 'tion'], ['enci', 'ence'], ['anci', 'ance'],
  ['izer', 'ize'], ['bli', 'ble'], ['alli', 'al'], ['entli', 'ent'], ['eli', 'e'],
  ['ousli', 'ous'], ['ization', 'ize'], ['ation', 'ate'], ['ator', 'ate'],
  ['alism', 'al'], ['iveness', 'ive'], ['fulness', 'ful'], ['ousness', 'ous'],
  ['aliti', 'al'], ['iviti', 'ive'], ['biliti', 'ble'], ['logi', 'log'],
];

const STEP3 = [
  ['icate', 'ic'], ['ative', ''], ['alize', 'al'], ['iciti', 'ic'],
  ['ical', 'ic'], ['ful', ''], ['ness', ''],
];

const STEP4 = [
  'al', 'ance', 'ence', 'er', 'ic', 'able', 'ible', 'ant', 'ement', 'ment',
  'ent', 'ion', 'ou', 'ism', 'ate', 'iti', 'ous', 'ive', 'ize',
].sort((a, b) => b.length - a.length);

/**
 * The full Porter (1980) stemming algorithm.
 * @param {string} word
 * @returns {string}
 */
export function porterStemmer(word) {
  let w = stringOf(word, 'word').toLowerCase().replace(/[^a-z]/g, '');
  if (w.length <= 2) return w;
  const ends = (suffix) => w.endsWith(suffix);
  const replace = (suffix, replacement) => {
    w = w.slice(0, -suffix.length) + replacement;
  };

  if (ends('sses')) w = w.slice(0, -2);
  else if (ends('ies')) w = w.slice(0, -2);
  else if (ends('ss')) { /* keep */ }
  else if (ends('s')) w = w.slice(0, -1);

  let step1b = false;
  if (ends('eed')) {
    if (measure(w.slice(0, -3)) > 0) w = w.slice(0, -1);
  } else if (ends('ed') && hasVowel(w.slice(0, -2))) {
    w = w.slice(0, -2);
    step1b = true;
  } else if (ends('ing') && hasVowel(w.slice(0, -3))) {
    w = w.slice(0, -3);
    step1b = true;
  }
  if (step1b) {
    if (ends('at') || ends('bl') || ends('iz')) w += 'e';
    else if (/(bb|dd|ff|gg|mm|nn|pp|rr|tt)$/.test(w)) w = w.slice(0, -1);
    else if (measure(w) === 1 && endsCvc(w)) w += 'e';
  }

  if (ends('y') && hasVowel(w.slice(0, -1))) w = w.slice(0, -1) + 'i';

  for (const [suffix, replacement] of STEP2) {
    if (ends(suffix)) {
      const stem = w.slice(0, -suffix.length);
      if (measure(stem) > 0) w = stem + replacement;
      break;
    }
  }

  for (const [suffix, replacement] of STEP3) {
    if (ends(suffix)) {
      const stem = w.slice(0, -suffix.length);
      if (measure(stem) > 0) w = stem + replacement;
      break;
    }
  }

  for (const suffix of STEP4) {
    if (ends(suffix)) {
      const stem = w.slice(0, -suffix.length);
      if (suffix === 'ion' && !/[st]$/.test(stem)) break;
      if (measure(stem) > 1) w = stem;
      break;
    }
  }

  if (ends('e')) {
    const stem = w.slice(0, -1);
    const m = measure(stem);
    if (m > 1 || (m === 1 && !endsCvc(stem))) w = stem;
  }
  if (ends('ll') && measure(w) > 1) w = w.slice(0, -1);
  return w;
}

/** @param {string[]} words @returns {string[]} */
export function stemWords(words) {
  if (!Array.isArray(words)) throw new TypeError('stemWords: expected words');
  return words.map((word) => porterStemmer(word));
}

/** Compact English stopword list. */
export const STOPWORDS = new Set([
  'a', 'about', 'above', 'after', 'again', 'against', 'all', 'am', 'an', 'and',
  'any', 'are', 'as', 'at', 'be', 'because', 'been', 'before', 'being', 'below',
  'between', 'both', 'but', 'by', 'can', 'could', 'did', 'do', 'does', 'doing',
  'down', 'during', 'each', 'few', 'for', 'from', 'further', 'had', 'has',
  'have', 'having', 'he', 'her', 'here', 'hers', 'herself', 'him', 'himself',
  'his', 'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its', 'itself', 'just',
  'me', 'more', 'most', 'my', 'myself', 'no', 'nor', 'not', 'now', 'of', 'off',
  'on', 'once', 'only', 'or', 'other', 'our', 'ours', 'ourselves', 'out',
  'over', 'own', 'same', 'she', 'should', 'so', 'some', 'such', 'than', 'that',
  'the', 'their', 'theirs', 'them', 'themselves', 'then', 'there', 'these',
  'they', 'this', 'those', 'through', 'to', 'too', 'under', 'until', 'up',
  'very', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'while',
  'who', 'whom', 'why', 'will', 'with', 'would', 'you', 'your', 'yours',
  'yourself', 'yourselves',
]);

/** @param {string} word @returns {boolean} */
export function isStopword(word) {
  return STOPWORDS.has(stringOf(word, 'word').toLowerCase());
}

/* ---------------------------------------------------------------------------
 * Vector-space models and ranking
 * ------------------------------------------------------------------------- */

/** @param {unknown} doc @param {string} name @returns {string[]} */
function docTokens(doc, name) {
  if (typeof doc === 'string') return tokenizeWords(doc);
  if (Array.isArray(doc)) return doc.map((token, i) => stringOf(token, `${name}[${i}]`).toLowerCase());
  throw new TypeError(`${name}: expected a string or token array`);
}

/** TF-IDF vectoriser with dense output rows. */
export class TfidfVectorizer {
  /**
   * @param {{sublinearTf?: boolean, smoothIdf?: boolean, norm?: 'l2'|'none'}} [options]
   */
  constructor(options = {}) {
    this.sublinearTf = Boolean(options.sublinearTf);
    this.smoothIdf = options.smoothIdf !== false;
    this.norm = options.norm == null ? 'l2' : options.norm;
    if (this.norm !== 'l2' && this.norm !== 'none') {
      throw new RangeError("TfidfVectorizer: norm must be 'l2' or 'none'");
    }
    this.terms = [];
    this.index = new Map();
    this.idf = [];
    this.documentCount = 0;
    this.fitted = false;
  }

  /** @param {Array<string|string[]>} documents @returns {this} */
  fit(documents) {
    if (!Array.isArray(documents) || documents.length === 0) {
      throw new TypeError('TfidfVectorizer.fit: expected non-empty documents');
    }
    const tokenised = documents.map((doc, i) => docTokens(doc, `documents[${i}]`));
    const df = new Map();
    for (const tokens of tokenised) {
      for (const token of new Set(tokens)) df.set(token, (df.get(token) || 0) + 1);
    }
    this.terms = [...df.keys()].sort();
    this.index = new Map(this.terms.map((term, i) => [term, i]));
    this.documentCount = tokenised.length;
    this.idf = this.terms.map((term) => {
      const count = df.get(term);
      return this.smoothIdf
        ? log((1 + this.documentCount) / (1 + count)) + 1
        : log(this.documentCount / count);
    });
    this.fitted = true;
    return this;
  }

  /** @param {Array<string|string[]>} documents @returns {number[][]} */
  transform(documents) {
    if (!this.fitted) throw new Error('TfidfVectorizer.transform: call fit first');
    if (!Array.isArray(documents) || documents.length === 0) {
      throw new TypeError('TfidfVectorizer.transform: expected non-empty documents');
    }
    return documents.map((doc, i) => {
      const tokens = docTokens(doc, `documents[${i}]`);
      const counts = new Map();
      for (const token of tokens) counts.set(token, (counts.get(token) || 0) + 1);
      const row = new Array(this.terms.length).fill(0);
      for (const [token, count] of counts) {
        const position = this.index.get(token);
        if (position === undefined) continue;
        const tf = this.sublinearTf ? 1 + log(count) : count;
        row[position] = tf * this.idf[position];
      }
      if (this.norm === 'l2') {
        let squared = 0;
        for (const value of row) squared += value * value;
        if (squared > 0) {
          const scale = 1 / sqrt(squared);
          for (let j = 0; j < row.length; j++) row[j] *= scale;
        }
      }
      return row;
    });
  }

  /** @param {Array<string|string[]>} documents @returns {number[][]} */
  fitTransform(documents) {
    return this.fit(documents).transform(documents);
  }

  /** @returns {string[]} */
  getFeatureNames() {
    return this.terms.slice();
  }
}

/**
 * Bag-of-words count matrix.
 * @param {Array<string|string[]>} documents
 * @param {string[]} [vocabulary]
 * @returns {{vectors: number[][], vocabulary: string[], index: Map<string, number>}}
 */
export function bagOfWords(documents, vocabulary) {
  if (!Array.isArray(documents) || documents.length === 0) {
    throw new TypeError('bagOfWords: expected non-empty documents');
  }
  const tokenised = documents.map((doc, i) => docTokens(doc, `documents[${i}]`));
  const terms = vocabulary ? stringArray(vocabulary, 'vocabulary') : [...new Set(tokenised.flat())].sort();
  const index = new Map(terms.map((term, i) => [term, i]));
  const vectors = tokenised.map((tokens) => {
    const row = new Array(terms.length).fill(0);
    for (const token of tokens) {
      const position = index.get(token);
      if (position !== undefined) row[position]++;
    }
    return row;
  });
  return { vectors, vocabulary: terms, index };
}

/** @param {number[]} row @returns {number} squared L2 norm */
function denseNorm(row) {
  let squared = 0;
  for (const value of row) squared += value * value;
  return squared;
}

/**
 * Cosine similarity for dense arrays or sparse Maps/plain objects.
 * @param {number[]|Map<string, number>|Record<string, number>} a
 * @param {number[]|Map<string, number>|Record<string, number>} b
 * @returns {number}
 */
export function cosineSimilarity(a, b) {
  const sparseA = a instanceof Map || (a && typeof a === 'object' && !Array.isArray(a));
  const sparseB = b instanceof Map || (b && typeof b === 'object' && !Array.isArray(b));
  const getA = (key) => (a instanceof Map ? a.get(key) || 0 : sparseA ? a[key] || 0 : a[key] || 0);
  const getB = (key) => (b instanceof Map ? b.get(key) || 0 : sparseB ? b[key] || 0 : b[key] || 0);
  if (!sparseA && !sparseB && a.length !== b.length) {
    throw new RangeError('cosineSimilarity: dense vectors differ in length');
  }
  let dot = 0;
  if (sparseA || sparseB) {
    const keys = new Set();
    if (a instanceof Map) for (const key of a.keys()) keys.add(key);
    else if (sparseA) Object.keys(a).forEach((key) => keys.add(key));
    else a.forEach((_, i) => keys.add(i));
    if (b instanceof Map) for (const key of b.keys()) keys.add(key);
    else if (sparseB) Object.keys(b).forEach((key) => keys.add(key));
    else b.forEach((_, i) => keys.add(i));
    for (const key of keys) dot += getA(key) * getB(key);
  } else {
    for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  }
  let normA = 0;
  let normB = 0;
  if (sparseA) {
    const values = a instanceof Map ? a.values() : Object.values(a);
    for (const value of values) normA += value * value;
  } else {
    normA = denseNorm(a);
  }
  if (sparseB) {
    const values = b instanceof Map ? b.values() : Object.values(b);
    for (const value of values) normB += value * value;
  } else {
    normB = denseNorm(b);
  }
  return normA === 0 || normB === 0 ? 0 : dot / (sqrt(normA) * sqrt(normB));
}

/**
 * Jaccard similarity of two containers.
 * @param {Array<string|number>|Set<string|number>} a
 * @param {Array<string|number>|Set<string|number>} b
 */
export function jaccardSimilarity(a, b) {
  const left = a instanceof Set ? a : new Set(a);
  const right = b instanceof Set ? b : new Set(b);
  if (left.size === 0 && right.size === 0) return 1;
  let intersection = 0;
  for (const value of left) if (right.has(value)) intersection++;
  return intersection / (left.size + right.size - intersection);
}

/** @param {string[]} tokens @returns {Map<string, number>} */
export function termFrequencies(tokens) {
  if (!Array.isArray(tokens)) throw new TypeError('termFrequencies: expected tokens');
  const counts = new Map();
  for (const token of tokens) {
    const word = stringOf(token, 'token');
    counts.set(word, (counts.get(word) || 0) + 1);
  }
  return counts;
}

/** Okapi BM25 index. */
export class BM25 {
  /** @param {Array<string|string[]>} corpus @param {{k1?: number, b?: number}} [options] */
  constructor(corpus, options = {}) {
    if (!Array.isArray(corpus) || corpus.length === 0) {
      throw new TypeError('BM25: expected a non-empty corpus');
    }
    this.k1 = options.k1 == null ? 1.5 : options.k1;
    this.b = options.b == null ? 0.75 : options.b;
    if (!(this.k1 > 0)) throw new RangeError('BM25: k1 must be positive');
    if (!(this.b >= 0 && this.b <= 1)) throw new RangeError('BM25: b must be in [0, 1]');
    this.documents = corpus.map((doc, i) => docTokens(doc, `corpus[${i}]`));
    this.lengths = this.documents.map((tokens) => tokens.length);
    this.averageLength = this.lengths.reduce((a, b) => a + b, 0) / this.lengths.length;
    const df = new Map();
    for (const tokens of this.documents) {
      for (const token of new Set(tokens)) df.set(token, (df.get(token) || 0) + 1);
    }
    const n = this.documents.length;
    this.idf = new Map([...df.entries()].map(([term, count]) => [
      term, log(1 + (n - count + 0.5) / (count + 0.5)),
    ]));
  }

  /**
   * Rank documents against a query. Zero-score documents are omitted.
   * @param {string|string[]} query
   * @returns {Array<{index: number, score: number}>}
   */
  rank(query) {
    const tokens = docTokens(query, 'query');
    if (tokens.length === 0) return [];
    const scores = this.documents.map((docTerms, index) => {
      const counts = new Map();
      for (const token of docTerms) counts.set(token, (counts.get(token) || 0) + 1);
      let score = 0;
      for (const token of tokens) {
        const tf = counts.get(token);
        if (!tf) continue;
        const idf = this.idf.get(token) || 0;
        const denominator = tf + this.k1 * (1 - this.b + (this.b * this.lengths[index]) / this.averageLength);
        score += idf * (tf * (this.k1 + 1)) / denominator;
      }
      return { index, score };
    });
    return scores.filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.index - b.index);
  }
}

/**
 * Rank docs by cosine similarity to a query using TF-IDF vectors.
 * @param {Array<string|string[]>} corpus
 * @param {string|string[]} query
 * @param {{sublinearTf?: boolean}} [options]
 */
export function rankByTfidf(corpus, query, options = {}) {
  if (!Array.isArray(corpus) || corpus.length === 0) {
    throw new TypeError('rankByTfidf: expected a non-empty corpus');
  }
  const vectorizer = new TfidfVectorizer(options);
  vectorizer.fit(corpus);
  const documents = vectorizer.transform(corpus);
  const [queryVector] = vectorizer.transform([docTokens(query, 'query')]);
  return documents.map((row, index) => ({ index, score: cosineSimilarity(row, queryVector) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index);
}

/**
 * TextRank keyword extraction over a word co-occurrence graph.
 * @param {string} text
 * @param {{topK?: number, window?: number}} [options]
 */
export function keywordExtraction(text, options = {}) {
  const topK = options.topK == null ? 10 : positiveInteger(options.topK, 'topK');
  const window = options.window == null ? 2 : positiveInteger(options.window, 'window');
  const tokens = tokenizeWords(nonEmptyString(text)).filter((token) =>
    token.length > 1 && !STOPWORDS.has(token) && /^[a-z]/.test(token));
  if (tokens.length === 0) return [];
  const graph = new Map(tokens.map((token) => [token, new Map()]));
  for (let i = 0; i < tokens.length; i++) {
    for (let j = i + 1; j <= mathMin(tokens.length - 1, i + window); j++) {
      if (tokens[i] === tokens[j]) continue;
      graph.get(tokens[i]).set(tokens[j], (graph.get(tokens[i]).get(tokens[j]) || 0) + 1);
      graph.get(tokens[j]).set(tokens[i], (graph.get(tokens[j]).get(tokens[i]) || 0) + 1);
    }
  }
  const nodes = [...graph.keys()];
  let scores = new Map(nodes.map((node) => [node, 1 / nodes.length]));
  const damping = 0.85;
  for (let iteration = 0; iteration < 30; iteration++) {
    const next = new Map(nodes.map((node) => [node, (1 - damping) / nodes.length]));
    let dangling = 0;
    for (const node of nodes) {
      const neighbours = graph.get(node);
      const score = scores.get(node);
      if (neighbours.size === 0) {
        dangling += score;
        continue;
      }
      const share = (damping * score) / neighbours.size;
      for (const neighbour of neighbours.keys()) next.set(neighbour, next.get(neighbour) + share);
    }
    if (dangling > 0) {
      const share = (damping * dangling) / nodes.length;
      for (const node of nodes) next.set(node, next.get(node) + share);
    }
    scores = next;
  }
  return nodes.map((word) => ({ word, score: scores.get(word) }))
    .sort((a, b) => b.score - a.score || (a.word < b.word ? -1 : 1))
    .slice(0, topK);
}

/**
 * RAKE-lite keyword phrases scored by word degree over frequency.
 * @param {string} text
 * @param {{topK?: number}} [options]
 */
export function rakeKeywords(text, options = {}) {
  const topK = options.topK == null ? 10 : positiveInteger(options.topK, 'topK');
  const tokens = tokenizeWords(nonEmptyString(text));
  if (tokens.length === 0) return [];
  const phrases = [];
  let current = [];
  for (const token of tokens) {
    if (STOPWORDS.has(token) || token.length < 2) {
      if (current.length) phrases.push(current);
      current = [];
    } else {
      current.push(token);
    }
  }
  if (current.length) phrases.push(current);
  const frequency = new Map();
  const degree = new Map();
  for (const phrase of phrases) {
    for (const word of phrase) frequency.set(word, (frequency.get(word) || 0) + 1);
    for (let i = 0; i < phrase.length - 1; i++) {
      degree.set(phrase[i], (degree.get(phrase[i]) || 0) + 1);
      degree.set(phrase[i + 1], (degree.get(phrase[i + 1]) || 0) + 1);
    }
  }
  const seen = new Set();
  const scored = [];
  for (const phrase of phrases) {
    const key = phrase.join(' ');
    if (seen.has(key)) continue;
    seen.add(key);
    let score = 0;
    for (const word of phrase) {
      score += ((degree.get(word) || 0) + (frequency.get(word) || 0)) / (frequency.get(word) || 1);
    }
    scored.push({ phrase: key, score });
  }
  return scored.sort((a, b) => b.score - a.score || (a.phrase < b.phrase ? -1 : 1)).slice(0, topK);
}

/* ---------------------------------------------------------------------------
 * Fuzzy matching and near-duplicates
 * ------------------------------------------------------------------------- */

/**
 * Levenshtein edit distance with two rolling rows.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function levenshtein(a, b) {
  const left = stringOf(a, 'a');
  const right = stringOf(b, 'b');
  if (left === right) return 0;
  if (left.length === 0) return right.length;
  if (right.length === 0) return left.length;
  let previous = Array.from({ length: right.length + 1 }, (_, i) => i);
  let current = new Array(right.length + 1).fill(0);
  for (let i = 1; i <= left.length; i++) {
    current[0] = i;
    for (let j = 1; j <= right.length; j++) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      current[j] = mathMin(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + cost);
    }
    const swap = previous;
    previous = current;
    current = swap;
  }
  return previous[right.length];
}

/**
 * Restricted Damerau–Levenshtein (optimal string alignment) distance.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function damerauLevenshtein(a, b) {
  const left = stringOf(a, 'a');
  const right = stringOf(b, 'b');
  if (left === right) return 0;
  const rows = left.length + 1;
  const cols = right.length + 1;
  const dp = Array.from({ length: rows }, () => new Array(cols).fill(0));
  for (let i = 0; i < rows; i++) dp[i][0] = i;
  for (let j = 0; j < cols; j++) dp[0][j] = j;
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      dp[i][j] = mathMin(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && left[i - 1] === right[j - 2] && left[i - 2] === right[j - 1]) {
        dp[i][j] = mathMin(dp[i][j], dp[i - 2][j - 2] + 1);
      }
    }
  }
  return dp[left.length][right.length];
}

/** @param {string} a @param {string} b @returns {number} */
export function longestCommonSubsequence(a, b) {
  const left = stringOf(a, 'a');
  const right = stringOf(b, 'b');
  let previous = new Array(right.length + 1).fill(0);
  for (let i = 1; i <= left.length; i++) {
    const current = new Array(right.length + 1).fill(0);
    for (let j = 1; j <= right.length; j++) {
      current[j] = left[i - 1] === right[j - 1]
        ? previous[j - 1] + 1
        : mathMax(previous[j], current[j - 1]);
    }
    previous = current;
  }
  return previous[right.length];
}

/** Jaro similarity. @param {string} a @param {string} b @returns {number} */
export function jaro(a, b) {
  const left = stringOf(a, 'a');
  const right = stringOf(b, 'b');
  if (left === right) return 1;
  if (left.length === 0 || right.length === 0) return 0;
  const window = mathMax(0, floor(mathMax(left.length, right.length) / 2) - 1);
  const leftMatched = new Array(left.length).fill(false);
  const rightMatched = new Array(right.length).fill(false);
  let matches = 0;
  for (let i = 0; i < left.length; i++) {
    const start = mathMax(0, i - window);
    const end = mathMin(right.length - 1, i + window);
    for (let j = start; j <= end; j++) {
      if (rightMatched[j] || left[i] !== right[j]) continue;
      leftMatched[i] = true;
      rightMatched[j] = true;
      matches++;
      break;
    }
  }
  if (matches === 0) return 0;
  let transpositions = 0;
  let k = 0;
  for (let i = 0; i < left.length; i++) {
    if (!leftMatched[i]) continue;
    while (!rightMatched[k]) k++;
    if (left[i] !== right[k]) transpositions++;
    k++;
  }
  transpositions /= 2;
  return (matches / left.length + matches / right.length + (matches - transpositions) / matches) / 3;
}

/**
 * Jaro–Winkler similarity.
 * @param {string} a
 * @param {string} b
 * @param {{prefixScale?: number, boostThreshold?: number}} [options]
 */
export function jaroWinkler(a, b, options = {}) {
  const left = stringOf(a, 'a');
  const right = stringOf(b, 'b');
  const scale = options.prefixScale == null ? 0.1 : options.prefixScale;
  const threshold = options.boostThreshold == null ? 0.7 : options.boostThreshold;
  const base = jaro(left, right);
  if (base <= threshold) return base;
  let prefix = 0;
  while (prefix < mathMin(4, left.length, right.length) && left[prefix] === right[prefix]) prefix++;
  return base + prefix * scale * (1 - base);
}

/**
 * Character-trigram profile of a text, with word boundary padding.
 * @param {string} text
 * @returns {Map<string, number>}
 */
export function trigramProfile(text) {
  const words = tokenizeWords(nonEmptyString(text));
  const profile = new Map();
  for (const word of words) {
    const padded = `  ${word}  `;
    for (let i = 0; i + 3 <= padded.length; i++) {
      const trigram = padded.slice(i, i + 3);
      profile.set(trigram, (profile.get(trigram) || 0) + 1);
    }
  }
  return profile;
}

/** @param {Map<string, number>} a @param {Map<string, number>} b @returns {number} */
function mapCosine(a, b) {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [key, value] of a) {
    normA += value * value;
    if (b.has(key)) dot += value * b.get(key);
  }
  for (const value of b.values()) normB += value * value;
  return normA === 0 || normB === 0 ? 0 : dot / (sqrt(normA) * sqrt(normB));
}

/** @param {string} a @param {string} b @returns {number} */
export function trigramSimilarity(a, b) {
  return mapCosine(trigramProfile(a), trigramProfile(b));
}

/** Prefix trie over words. */
export class Trie {
  constructor() {
    this.root = { children: new Map(), word: false };
  }

  /** @param {string} word @returns {this} */
  insert(word) {
    const text = stringOf(word, 'word');
    let node = this.root;
    for (const ch of text) {
      if (!node.children.has(ch)) node.children.set(ch, { children: new Map(), word: false });
      node = node.children.get(ch);
    }
    node.word = true;
    return this;
  }

  /** @param {string} word @returns {boolean} */
  contains(word) {
    const node = this.nodeFor(stringOf(word, 'word'));
    return Boolean(node && node.word);
  }

  /** @param {string} prefix @returns {boolean} */
  startsWith(prefix) {
    return Boolean(this.nodeFor(stringOf(prefix, 'prefix')));
  }

  /** @param {string} prefix @returns {object|null} */
  nodeFor(prefix) {
    let node = this.root;
    for (const ch of prefix) {
      node = node.children.get(ch);
      if (!node) return null;
    }
    return node;
  }

  /**
   * @param {string} [prefix]
   * @param {number} [limit]
   * @returns {string[]}
   */
  complete(prefix = '', limit = Infinity) {
    const node = this.nodeFor(stringOf(prefix, 'prefix'));
    if (!node) return [];
    const out = [];
    const walk = (current, word) => {
      if (out.length >= limit) return;
      if (current.word) out.push(word);
      for (const key of [...current.children.keys()].sort()) {
        walk(current.children.get(key), word + key);
        if (out.length >= limit) return;
      }
    };
    walk(node, stringOf(prefix, 'prefix'));
    return out;
  }

  /** @returns {string[]} */
  words() {
    return this.complete('');
  }
}

/**
 * Spell suggestions by edit distance over a vocabulary or Trie.
 * @param {string} word
 * @param {string[]|Trie} vocabulary
 * @param {{maxDistance?: number, limit?: number}} [options]
 */
export function spellSuggest(word, vocabulary, options = {}) {
  const target = stringOf(word, 'word').toLowerCase();
  const maxDistance = options.maxDistance == null ? 2 : positiveInteger(options.maxDistance, 'maxDistance');
  const limit = options.limit == null ? 5 : positiveInteger(options.limit, 'limit');
  const words = vocabulary instanceof Trie
    ? vocabulary.words()
    : vocabulary instanceof Set
      ? [...vocabulary]
      : stringArray(vocabulary, 'vocabulary');
  return words
    .filter((candidate) => abs(candidate.length - target.length) <= maxDistance)
    .map((candidate) => ({ candidate, distance: levenshtein(target, candidate.toLowerCase()) }))
    .filter((entry) => entry.distance <= maxDistance && entry.distance > 0)
    .sort((a, b) => a.distance - b.distance
      || a.candidate.length - b.candidate.length
      || (a.candidate < b.candidate ? -1 : 1))
    .slice(0, limit)
    .map((entry) => entry.candidate);
}

/* ---------------------------------------------------------------------------
 * Sentiment, language profiles and readability
 * ------------------------------------------------------------------------- */

const SENTIMENT = new Map(Object.entries({
  good: 2, great: 3, excellent: 4, amazing: 4, awesome: 4, wonderful: 4,
  fantastic: 4, superb: 4, brilliant: 3, best: 4, love: 3, loved: 3, like: 1.5,
  liked: 1.5, enjoy: 2, enjoyed: 2, happy: 3, glad: 2, pleased: 2, satisfied: 2,
  delightful: 3, perfect: 4, beautiful: 2, nice: 2, friendly: 2, kind: 2,
  helpful: 2, useful: 2, reliable: 2, comfortable: 2, convenient: 2, delicious: 3,
  tasty: 2, fresh: 1, clean: 2, safe: 2, strong: 1, healthy: 2, fair: 1,
  honest: 2, brave: 2, proud: 2, smart: 2, clever: 2, funny: 2, interesting: 2,
  recommend: 2, recommended: 2, success: 3, win: 3, won: 3, hope: 1, trust: 2,
  agree: 1, calm: 1, bright: 1, rich: 1, fast: 1, easy: 1, quiet: 1,
  bad: -2, terrible: -4, awful: -4, horrible: -4, hate: -3, hated: -3,
  dislike: -2, poor: -2, sad: -2, angry: -3, boring: -2, bored: -2, worst: -4,
  ugly: -2, dirty: -2, dangerous: -3, lose: -3, lost: -2, fail: -3, failed: -3,
  disappointed: -3, disappointing: -3, annoying: -2, broken: -2, useless: -3,
  rude: -2, cruel: -3, worried: -2, tired: -1, stale: -2, dark: -1, loud: -1,
  slow: -1, hard: -1, weak: -2, sick: -2, unfair: -2, dishonest: -3,
  cowardly: -2, ashamed: -2, stupid: -2, foolish: -2, unreliable: -2,
  uncomfortable: -2, inconvenient: -2, disgusting: -4, bland: -1, regret: -2,
  fear: -2, doubt: -1, disagree: -1, difficult: -1, problem: -2, trouble: -2,
  hurt: -2, pain: -3, cry: -2, miss: -1, sorry: -1,
}));

const NEGATORS = new Set([
  'not', 'no', 'never', 'none', 'nobody', 'nothing', 'neither', 'nor', 'cannot',
  "can't", "don't", "doesn't", "didn't", "isn't", "aren't", "wasn't", "weren't",
  "won't", "wouldn't", "shouldn't", "couldn't", 'hardly', 'barely', 'scarcely',
  'without', 'lack', 'lacks', 'lacked',
]);

const INTENSIFIERS = new Map(Object.entries({
  very: 1.5, extremely: 2, really: 1.5, so: 1.3, incredibly: 2, absolutely: 1.8,
  totally: 1.5, completely: 1.6, quite: 1.2, slightly: 0.5, somewhat: 0.7,
  rather: 1.2, especially: 1.4, highly: 1.5,
}));

/**
 * Lexicon sentiment with negation, intensifiers and bounded compound score.
 * @param {string} text
 * @returns {{score: number, compound: number, positive: number, negative: number,
 *            tokensExamined: number}}
 */
export function lexiconSentiment(text) {
  const input = nonEmptyString(text);
  const tokens = tokenizeWords(input);
  let score = 0;
  let positive = 0;
  let negative = 0;
  for (let i = 0; i < tokens.length; i++) {
    let value = SENTIMENT.get(tokens[i]) || 0;
    if (value === 0) continue;
    let multiplier = 1;
    for (let back = 1; back <= 2 && i - back >= 0; back++) {
      const previous = tokens[i - back];
      if (NEGATORS.has(previous)) value *= -0.8;
      const intensifier = INTENSIFIERS.get(previous);
      if (intensifier) multiplier *= intensifier;
    }
    value *= multiplier;
    score += value;
    if (value > 0) positive++;
    else if (value < 0) negative++;
  }
  let compound = score / sqrt(score * score + 4);
  if (score > 0 && /!/.test(input)) compound = mathMin(1, compound * 1.1);
  return { score, compound, positive, negative, tokensExamined: tokens.length };
}

const LANGUAGE_SAMPLES = {
  en: 'The quick brown fox jumps over the lazy dog and then runs through the green fields where the children play in the warm summer weather.',
  es: 'El rapido zorro marron salta sobre el perro perezoso y luego corre por los campos verdes donde los ninos juegan en el calido verano.',
  fr: 'Le renard brun rapide saute par-dessus le chien paresseux puis court a travers les champs verts ou les enfants jouent dans la chaleur de l ete.',
  de: 'Der schnelle braune Fuchs springt uber den faulen Hund und lauft dann durch die grunen Felder wo die Kinder im warmen Sommer spielen.',
  pt: 'A rapida raposa marrom salta sobre o cao preguicoso e depois corre pelos campos verdes onde as criancas brincam no verao quente.',
  it: 'La rapida volpe marrone salta sopra il cane pigro e poi corre attraverso i campi verdi dove i bambini giocano nella calda estate.',
};

let languageCache = null;

/** @returns {Record<string, Map<string, number>>} */
function languageProfiles() {
  if (!languageCache) {
    languageCache = {};
    for (const [language, sample] of Object.entries(LANGUAGE_SAMPLES)) {
      languageCache[language] = trigramProfile(sample);
    }
  }
  return languageCache;
}

/**
 * Demonstration language identification by trigram cosine similarity.
 * @param {string} text
 * @returns {{language: string, scores: Record<string, number>}}
 */
export function languageDetect(text) {
  const profile = trigramProfile(nonEmptyString(text));
  const scores = {};
  let best = '';
  let bestScore = -Infinity;
  for (const [language, languageProfile] of Object.entries(languageProfiles())) {
    const score = mapCosine(profile, languageProfile);
    scores[language] = score;
    if (score > bestScore) {
      bestScore = score;
      best = language;
    }
  }
  return { language: best, scores };
}

/**
 * Flesch, Flesch–Kincaid and Gunning Fog readability scores.
 * @param {string} text
 */
export function readability(text) {
  const input = nonEmptyString(text);
  const sentences = tokenizeSentences(input);
  const words = tokenizeWords(input);
  if (sentences.length === 0 || words.length === 0) {
    throw new RangeError('readability: expected at least one word and sentence');
  }
  let syllables = 0;
  let complexWords = 0;
  for (const word of words) {
    const count = countSyllables(word);
    syllables += count;
    if (count >= 3) complexWords++;
  }
  const wordsPerSentence = words.length / sentences.length;
  const syllablesPerWord = syllables / words.length;
  return {
    words: words.length,
    sentences: sentences.length,
    syllables,
    complexWords,
    fleschReadingEase: 206.835 - 1.015 * wordsPerSentence - 84.6 * syllablesPerWord,
    fleschKincaidGrade: 0.39 * wordsPerSentence + 11.8 * syllablesPerWord - 15.59,
    gunningFog: 0.4 * (wordsPerSentence + (100 * complexWords) / words.length),
  };
}

/** Multinomial naive Bayes over tokenised text. */
export function trainNaiveBayesText(documents, labels, options = {}) {
  if (!Array.isArray(documents) || documents.length === 0) {
    throw new TypeError('trainNaiveBayesText: expected non-empty documents');
  }
  if (!Array.isArray(labels) || labels.length !== documents.length) {
    throw new RangeError('trainNaiveBayesText: labels must match documents');
  }
  const smoothing = options.smoothing == null ? 1 : options.smoothing;
  if (!(smoothing > 0)) throw new RangeError('trainNaiveBayesText: smoothing must be positive');
  const tokenised = documents.map((doc, i) => docTokens(doc, `documents[${i}]`));
  const classes = [...new Set(labels)].sort();
  const vocabulary = [...new Set(tokenised.flat())].sort();
  const index = new Map(vocabulary.map((term, i) => [term, i]));
  const counts = classes.map(() => new Array(vocabulary.length).fill(smoothing));
  const totals = classes.map(() => smoothing * vocabulary.length);
  const priors = classes.map(() => 0);
  const classCounts = classes.map(() => 0);
  for (let i = 0; i < tokenised.length; i++) {
    const c = classes.indexOf(labels[i]);
    classCounts[c]++;
    for (const token of tokenised[i]) {
      const position = index.get(token);
      if (position === undefined) continue;
      counts[c][position]++;
      totals[c]++;
    }
  }
  for (let c = 0; c < classes.length; c++) priors[c] = classCounts[c] / tokenised.length;
  const logProbabilities = (text) => {
    const tokens = docTokens(text, 'text');
    return classes.map((_, c) => {
      let logp = log(priors[c]);
      for (const token of tokens) {
        const position = index.get(token);
        if (position === undefined) continue;
        logp += log(counts[c][position] / totals[c]);
      }
      return logp;
    });
  };
  const predictProba = (text) => {
    const logits = logProbabilities(text);
    const max = mathMax(...logits);
    const exps = logits.map((value) => exp(value - max));
    const sum = exps.reduce((a, b) => a + b, 0);
    return new Map(classes.map((label, i) => [label, exps[i] / sum]));
  };
  return {
    classes,
    vocabulary,
    priors,
    predict: (text) => classes[argmax(logProbabilities(text))],
    predictProba,
  };
}

/** @param {number[]} values @returns {number} */
function argmax(values) {
  let best = 0;
  for (let i = 1; i < values.length; i++) if (values[i] > values[best]) best = i;
  return best;
}

/* ---------------------------------------------------------------------------
 * Near-duplicate detection
 * ------------------------------------------------------------------------- */

/**
 * Word-shingle set.
 * @param {string} text
 * @param {number} [k]
 * @returns {Set<string>}
 */
export function shingleSet(text, k = 3) {
  positiveInteger(k, 'k');
  const tokens = tokenizeWords(nonEmptyString(text));
  const out = new Set();
  for (let i = 0; i + k <= tokens.length; i++) out.add(tokens.slice(i, i + k).join(' '));
  return out;
}

/** @param {string} value @param {number} seed @returns {number} */
function hashString(value, seed) {
  let hash = (2166136261 ^ seed) >>> 0;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * MinHash signature of a shingle set.
 * @param {Set<string>} shingles
 * @param {number} [hashes]
 * @param {number} [seed]
 * @returns {Uint32Array}
 */
export function minhashSignature(shingles, hashes = 64, seed = 1) {
  if (!(shingles instanceof Set)) throw new TypeError('minhashSignature: expected a Set');
  const count = positiveInteger(hashes, 'hashes');
  const signature = new Uint32Array(count).fill(0xffffffff);
  for (const shingle of shingles) {
    for (let i = 0; i < count; i++) {
      const value = hashString(shingle, (seed + imul(i, 0x9e3779b9)) >>> 0);
      if (value < signature[i]) signature[i] = value;
    }
  }
  return signature;
}

/**
 * Estimate Jaccard similarity from two MinHash signatures.
 * @param {Uint32Array|number[]} a
 * @param {Uint32Array|number[]} b
 * @returns {number}
 */
export function jaccardEstimate(a, b) {
  if (!a || !b || a.length !== b.length) {
    throw new RangeError('jaccardEstimate: signatures differ in length');
  }
  if (a.length === 0) throw new RangeError('jaccardEstimate: empty signatures');
  let equal = 0;
  for (let i = 0; i < a.length; i++) if (a[i] === b[i]) equal++;
  return equal / a.length;
}
