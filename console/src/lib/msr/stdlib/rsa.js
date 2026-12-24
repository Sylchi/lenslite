/**
 * Pure-JS RSA key generation, RSA-OAEP and RSA-PSS.
 *
 * Keys are plain objects of BigInt fields, matching what `der.js` reads and
 * writes. Private operations use the CRT parameters and are correct but not
 * constant-time; use a hardened implementation for side-channel-sensitive
 * workloads.
 */

import {
  bigIntToBytes as intToBytes, bytesToBigInt as bytesToInt, mod, modInverse,
  modPow,
} from './bigint.js';
import { bytesEqual, concatBytes, toBytes } from './bytes.js';
import { hash } from './hash.js';
import { randomBigInt, randomBytes } from './random.js';

const SMALL_PRIMES = [
  3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n, 41n, 43n, 47n, 53n,
  59n, 61n, 67n, 71n, 73n, 79n, 83n, 89n, 97n, 101n, 103n, 107n, 109n, 113n,
  127n, 131n, 137n, 139n, 149n, 151n, 157n, 163n, 167n, 173n, 179n, 181n,
  191n, 193n, 197n, 199n, 211n, 223n, 227n, 229n, 233n, 239n, 241n, 251n,
  257n, 263n, 269n, 271n, 277n, 281n, 283n, 293n, 307n, 311n, 313n, 317n,
];

/** @param {bigint} a @param {bigint} b @returns {bigint} */
function gcd(a, b) {
  let x = a;
  let y = b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

/** @param {bigint} value @returns {number} */
function bitLength(value) {
  return value.toString(2).length;
}

/** @param {bigint} candidate @param {number} rounds @returns {boolean} */
function isProbablePrime(candidate, rounds = 40) {
  if (candidate < 2n) return false;
  for (const prime of SMALL_PRIMES) {
    if (candidate === prime) return true;
    if (candidate % prime === 0n) return false;
  }
  let d = candidate - 1n;
  let shift = 0;
  while ((d & 1n) === 0n) {
    d >>= 1n;
    shift++;
  }
  const limit = candidate - 3n;
  for (let round = 0; round < rounds; round++) {
    const base = 2n + randomBigInt(limit);
    let x = modPow(base, d, candidate);
    if (x === 1n || x === candidate - 1n) continue;
    let composite = true;
    for (let i = 1; i < shift; i++) {
      x = (x * x) % candidate;
      if (x === candidate - 1n) {
        composite = false;
        break;
      }
    }
    if (composite) return false;
  }
  return true;
}

/** @param {number} bits @param {bigint} e @returns {bigint} */
function generatePrime(bits, e) {
  if (bits < 2) throw new RangeError('rsa: prime size must be at least 2 bits');
  const top = 1n << BigInt(bits - 1);
  for (;;) {
    let candidate = randomBigInt(1n << BigInt(bits));
    candidate |= top;
    candidate |= 1n;
    if (candidate <= top) continue;
    if (gcd(e, candidate - 1n) !== 1n) continue;
    let skip = false;
    for (const prime of SMALL_PRIMES) {
      if (candidate % prime === 0n) {
        skip = true;
        break;
      }
    }
    if (skip) continue;
    if (isProbablePrime(candidate)) return candidate;
  }
}

/**
 * Generate an RSA key pair.
 * @param {number} [bits] modulus size, defaults to 2048
 * @param {bigint|number} [e] public exponent, defaults to 65537
 * @returns {{n: bigint, e: bigint, d: bigint, p: bigint, q: bigint, dp: bigint, dq: bigint, qInv: bigint, bits: number}}
 */
export function rsaGenerateKeyPair(bits = 2048, e = 65537) {
  const size = Number(bits);
  if (!Number.isInteger(size) || size < 512 || size % 2 !== 0) {
    throw new RangeError('rsaGenerateKeyPair: bits must be an even integer >= 512');
  }
  const exponent = typeof e === 'bigint' ? e : BigInt(e);
  if (exponent < 3n || (exponent & 1n) === 0n) {
    throw new RangeError('rsaGenerateKeyPair: public exponent must be odd and >= 3');
  }

  const primeBits = size >> 1;
  for (;;) {
    const p = generatePrime(primeBits, exponent);
    let q = generatePrime(primeBits, exponent);
    if (p === q) continue;
    const n = p * q;
    if (bitLength(n) !== size) continue;
    const lambda = (p - 1n) / gcd(p - 1n, q - 1n) * (q - 1n);
    let d;
    try {
      d = modInverse(exponent, lambda);
    } catch {
      continue;
    }
    return {
      n,
      e: exponent,
      d,
      p,
      q,
      dp: d % (p - 1n),
      dq: d % (q - 1n),
      qInv: modInverse(q, p),
      bits: size,
    };
  }
}

/**
 * Public half of a key object.
 * @param {{n: bigint, e: bigint}} key
 * @returns {{n: bigint, e: bigint}}
 */
export function rsaPublicKey(key) {
  if (!key || typeof key.n !== 'bigint' || typeof key.e !== 'bigint') {
    throw new TypeError('rsaPublicKey: expected a key with bigint n and e');
  }
  return { n: key.n, e: key.e };
}

/** @param {object} key @param {bigint} value @returns {bigint} */
function privateOperation(key, value) {
  if (key.p == null || key.q == null || key.dp == null || key.dq == null || key.qInv == null) {
    return modPow(value, key.d, key.n);
  }
  const m1 = modPow(value, key.dp, key.p);
  const m2 = modPow(value, key.dq, key.q);
  const h = mod((m1 - m2) * key.qInv, key.p);
  return m2 + h * key.q;
}

/** @param {string} name @param {Uint8Array} seed @param {number} length @returns {Uint8Array} */
function mgf1(name, seed, length) {
  const seedBytes = toBytes(seed);
  const output = new Uint8Array(length);
  const hLen = hash(name, new Uint8Array(0)).length;
  let offset = 0;
  for (let counter = 0; offset < length; counter++) {
    const index = new Uint8Array([
      (counter >>> 24) & 0xff,
      (counter >>> 16) & 0xff,
      (counter >>> 8) & 0xff,
      counter & 0xff,
    ]);
    const block = hash(name, concatBytes(seedBytes, index));
    const take = hLen < length - offset ? hLen : length - offset;
    output.set(block.subarray(0, take), offset);
    offset += take;
  }
  return output;
}

/** @param {object} key @returns {number} */
function modulusBytes(key) {
  return (bitLength(key.n) + 7) >> 3;
}

/**
 * RSAES-OAEP encryption (RFC 8017).
 * @param {{n: bigint, e: bigint}} publicKey
 * @param {any} message
 * @param {{hash?: string, label?: any}} [options]
 * @returns {Uint8Array}
 */
export function rsaOaepEncrypt(publicKey, message, options = {}) {
  const key = rsaPublicKey(publicKey);
  const name = String(options.hash || 'sha256').toLowerCase();
  const hLen = hash(name, new Uint8Array(0)).length;
  const k = modulusBytes(key);
  const data = toBytes(message);
  if (data.length > k - 2 * hLen - 2) {
    throw new RangeError('rsaOaepEncrypt: message too long for key and hash');
  }
  const label = options.label == null ? new Uint8Array(0) : toBytes(options.label);
  const labelHash = hash(name, label);

  const ps = new Uint8Array(k - data.length - 2 * hLen - 2);
  const db = concatBytes(labelHash, ps, Uint8Array.of(1), data);
  const seed = randomBytes(hLen);
  const dbMask = mgf1(name, seed, k - hLen - 1);
  const maskedDb = new Uint8Array(db.length);
  for (let i = 0; i < db.length; i++) maskedDb[i] = db[i] ^ dbMask[i];
  const seedMask = mgf1(name, maskedDb, hLen);
  const maskedSeed = new Uint8Array(hLen);
  for (let i = 0; i < hLen; i++) maskedSeed[i] = seed[i] ^ seedMask[i];

  const em = concatBytes(Uint8Array.of(0), maskedSeed, maskedDb);
  const encoded = bytesToInt(em);
  if (encoded >= key.n) throw new Error('rsaOaepEncrypt: encoded message out of range');
  return intToBytes(modPow(encoded, key.e, key.n), k);
}

/**
 * RSAES-OAEP decryption.
 * @param {object} privateKey
 * @param {any} ciphertext
 * @param {{hash?: string, label?: any}} [options]
 * @returns {Uint8Array}
 */
export function rsaOaepDecrypt(privateKey, ciphertext, options = {}) {
  const name = String(options.hash || 'sha256').toLowerCase();
  const hLen = hash(name, new Uint8Array(0)).length;
  const k = modulusBytes(privateKey);
  const input = toBytes(ciphertext);
  if (input.length !== k) throw new RangeError('rsaOaepDecrypt: ciphertext length does not match key');
  const encoded = bytesToInt(input);
  if (encoded >= privateKey.n) throw new Error('rsaOaepDecrypt: ciphertext out of range');

  const em = intToBytes(privateOperation(privateKey, encoded), k);
  if (em[0] !== 0) throw new Error('rsaOaepDecrypt: invalid padding');
  const maskedSeed = em.subarray(1, 1 + hLen);
  const maskedDb = em.subarray(1 + hLen);
  const seedMask = mgf1(name, maskedDb, hLen);
  const seed = new Uint8Array(hLen);
  for (let i = 0; i < hLen; i++) seed[i] = maskedSeed[i] ^ seedMask[i];
  const dbMask = mgf1(name, seed, k - hLen - 1);
  const db = new Uint8Array(maskedDb.length);
  for (let i = 0; i < db.length; i++) db[i] = maskedDb[i] ^ dbMask[i];

  const label = options.label == null ? new Uint8Array(0) : toBytes(options.label);
  const labelHash = hash(name, label);
  if (!bytesEqual(db.subarray(0, hLen), labelHash)) throw new Error('rsaOaepDecrypt: label hash mismatch');

  let index = hLen;
  while (index < db.length && db[index] === 0) index++;
  if (index >= db.length || db[index] !== 1) throw new Error('rsaOaepDecrypt: invalid padding');
  return Uint8Array.from(db.subarray(index + 1));
}

/**
 * RSA-PSS signing over a prehashed message.
 * @param {object} privateKey
 * @param {any} digest prehashed message
 * @param {{hash?: string, saltLength?: number}} [options]
 * @returns {Uint8Array}
 */
export function rsaPssSign(privateKey, digest, options = {}) {
  const name = String(options.hash || 'sha256').toLowerCase();
  const hLen = hash(name, new Uint8Array(0)).length;
  const mHash = toBytes(digest);
  if (mHash.length !== hLen) throw new RangeError(`rsaPssSign: digest must be ${hLen} bytes`);
  const modBits = bitLength(privateKey.n);
  const emBits = modBits - 1;
  const emLen = (emBits + 7) >> 3;
  const saltLength = options.saltLength == null ? hLen : Number(options.saltLength);
  if (!Number.isInteger(saltLength) || saltLength < 0) {
    throw new RangeError('rsaPssSign: invalid salt length');
  }
  if (emLen < hLen + saltLength + 2) throw new RangeError('rsaPssSign: key too small for salt length');

  const salt = randomBytes(saltLength);
  const h = hash(name, concatBytes(new Uint8Array(8), mHash, salt));
  const ps = new Uint8Array(emLen - saltLength - hLen - 2);
  const db = concatBytes(ps, Uint8Array.of(1), salt);
  const dbMask = mgf1(name, h, emLen - hLen - 1);
  const maskedDb = new Uint8Array(db.length);
  for (let i = 0; i < db.length; i++) maskedDb[i] = db[i] ^ dbMask[i];
  const unused = 8 * emLen - emBits;
  if (unused > 0) maskedDb[0] &= 0xff >>> unused;
  const em = concatBytes(maskedDb, h, Uint8Array.of(0xbc));
  const encoded = bytesToInt(em);
  if (encoded >= privateKey.n) throw new Error('rsaPssSign: encoded message out of range');
  return intToBytes(privateOperation(privateKey, encoded), modulusBytes(privateKey));
}

/**
 * RSA-PSS verification over a prehashed message.
 * @param {{n: bigint, e: bigint}} publicKey
 * @param {any} digest prehashed message
 * @param {any} signature
 * @param {{hash?: string, saltLength?: number}} [options]
 * @returns {boolean}
 */
export function rsaPssVerify(publicKey, digest, signature, options = {}) {
  try {
    const key = rsaPublicKey(publicKey);
    const name = String(options.hash || 'sha256').toLowerCase();
    const hLen = hash(name, new Uint8Array(0)).length;
    const mHash = toBytes(digest);
    if (mHash.length !== hLen) return false;
    const modBits = bitLength(key.n);
    const emBits = modBits - 1;
    const emLen = (emBits + 7) >> 3;
    const sig = toBytes(signature);
    if (sig.length !== modulusBytes(key)) return false;
    const s = bytesToInt(sig);
    if (s >= key.n) return false;
    const em = intToBytes(modPow(s, key.e, key.n), emLen);

    const h = em.subarray(emLen - hLen - 1, emLen - 1);
    if (em[emLen - 1] !== 0xbc) return false;
    const maskedDb = em.subarray(0, emLen - hLen - 1);
    const unused = 8 * emLen - emBits;
    if (unused > 0 && (maskedDb[0] & (0xff << (8 - unused))) !== 0) return false;
    const dbMask = mgf1(name, h, emLen - hLen - 1);
    const db = new Uint8Array(maskedDb.length);
    for (let i = 0; i < db.length; i++) db[i] = maskedDb[i] ^ dbMask[i];
    if (unused > 0) db[0] &= 0xff >>> unused;

    let index = 0;
    while (index < db.length && db[index] === 0) index++;
    if (index >= db.length || db[index] !== 1) return false;
    const salt = db.subarray(index + 1);
    const expected = hash(name, concatBytes(new Uint8Array(8), mHash, salt));
    return bytesEqual(expected, h);
  } catch {
    return false;
  }
}

/**
 * PKCS#1 v1.5 DigestInfo prefixes (RFC 8017 section 9.2, note 1).
 * @type {Record<string, Uint8Array>}
 */
const DIGEST_INFO_PREFIX = {
  sha1: Uint8Array.from([0x30, 0x21, 0x30, 0x09, 0x06, 0x05, 0x2b, 0x0e, 0x03, 0x02, 0x1a,
    0x05, 0x00, 0x04, 0x14]),
  sha256: Uint8Array.from([0x30, 0x31, 0x30, 0x0d, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65,
    0x03, 0x04, 0x02, 0x01, 0x05, 0x00, 0x04, 0x20]),
  sha384: Uint8Array.from([0x30, 0x41, 0x30, 0x0d, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65,
    0x03, 0x04, 0x02, 0x02, 0x05, 0x00, 0x04, 0x30]),
  sha512: Uint8Array.from([0x30, 0x51, 0x30, 0x0d, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65,
    0x03, 0x04, 0x02, 0x03, 0x05, 0x00, 0x04, 0x40]),
};

/** @param {string} name @param {Uint8Array} digest @returns {Uint8Array} */
function digestInfo(name, digest) {
  const prefix = DIGEST_INFO_PREFIX[name];
  if (!prefix) throw new RangeError(`rsaPkcs1: unsupported hash "${name}"`);
  const expected = hash(name, new Uint8Array(0)).length;
  if (digest.length !== expected) {
    throw new RangeError(`rsaPkcs1: digest must be ${expected} bytes for ${name}`);
  }
  return concatBytes(prefix, digest);
}

/**
 * RSASSA-PKCS1-v1_5 signing over a prehashed message.
 * @param {object} privateKey
 * @param {any} digest prehashed message
 * @param {{hash?: string}} [options]
 * @returns {Uint8Array}
 */
export function rsaPkcs1Sign(privateKey, digest, options = {}) {
  const name = String(options.hash || 'sha256').toLowerCase();
  const k = modulusBytes(privateKey);
  const t = digestInfo(name, toBytes(digest));
  if (t.length > k - 11) throw new RangeError('rsaPkcs1Sign: key too small for digest');
  const em = new Uint8Array(k);
  em[1] = 0x01;
  em.fill(0xff, 2, k - t.length - 1);
  em.set(t, k - t.length);
  const encoded = bytesToInt(em);
  if (encoded >= privateKey.n) throw new Error('rsaPkcs1Sign: encoded message out of range');
  return intToBytes(privateOperation(privateKey, encoded), k);
}

/**
 * RSASSA-PKCS1-v1_5 verification over a prehashed message.
 * @param {{n: bigint, e: bigint}} publicKey
 * @param {any} digest prehashed message
 * @param {any} signature
 * @param {{hash?: string}} [options]
 * @returns {boolean}
 */
export function rsaPkcs1Verify(publicKey, digest, signature, options = {}) {
  try {
    const key = rsaPublicKey(publicKey);
    const name = String(options.hash || 'sha256').toLowerCase();
    const k = modulusBytes(key);
    const sig = toBytes(signature);
    if (sig.length !== k) return false;
    const s = bytesToInt(sig);
    if (s >= key.n) return false;
    const em = intToBytes(modPow(s, key.e, key.n), k);
    const expected = digestInfo(name, toBytes(digest));
    if (em[0] !== 0x00 || em[1] !== 0x01) return false;
    const separator = k - expected.length - 1;
    if (separator < 2) return false;
    for (let i = 2; i < separator; i++) if (em[i] !== 0xff) return false;
    if (em[separator] !== 0x00) return false;
    return bytesEqual(em.subarray(separator + 1), expected);
  } catch {
    return false;
  }
}

export { modPow, modInverse, isProbablePrime };
