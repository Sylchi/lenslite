/**
 * Pure-JS DER/PEM helpers for asymmetric keys and signatures.
 *
 * The encoders cover the formats Node, OpenSSL and browsers accept for the
 * curves and key types implemented in this stdlib: SEC1 EC private keys,
 * PKCS#8 private keys, SubjectPublicKeyInfo public keys, PKCS#1 RSA keys and
 * ECDSA `SEQUENCE { r, s }` signatures. Key material stays raw `Uint8Array`
 * (or BigInt fields for RSA); these helpers only wrap/unwrap it.
 */

import { base64Decode, base64Encode, concatBytes, toBytes } from './bytes.js';
import { bigIntToBytes, bytesToBigInt } from './bigint.js';
import { CURVES, ecPublicKey } from './ec.js';

const RSA_OID = '1.2.840.113549.1.1.1';
const EC_PUBLIC_KEY_OID = '1.2.840.10045.2.1';
const ED25519_OID = '1.3.101.112';
const X25519_OID = '1.3.101.110';

const CURVE_BY_OID = new Map();
for (const curve of Object.values(CURVES)) {
  if (!CURVE_BY_OID.has(curve.oid)) CURVE_BY_OID.set(curve.oid, curve);
}

export { bigIntToBytes, bytesToBigInt };

/** @param {number} length @returns {Uint8Array} */
function derLength(length) {
  if (length < 0) throw new RangeError('der: negative length');
  if (length < 0x80) return Uint8Array.of(length);
  const parts = [];
  let current = length;
  while (current > 0) {
    parts.push(current & 0xff);
    current >>>= 8;
  }
  parts.reverse();
  return Uint8Array.from([0x80 | parts.length, ...parts]);
}

/**
 * Encode one DER TLV.
 * @param {number} tag
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} content
 * @returns {Uint8Array}
 */
export function derEncode(tag, content) {
  const body = toBytes(content);
  return concatBytes(Uint8Array.of(tag), derLength(body.length), body);
}

/** @param {...Uint8Array} items @returns {Uint8Array} */
export function derSequence(...items) {
  return derEncode(0x30, concatBytes(...items));
}

/** @param {...Uint8Array} items @returns {Uint8Array} */
export function derSet(...items) {
  return derEncode(0x31, concatBytes(...items));
}

/** @returns {Uint8Array} */
export function derNull() {
  return Uint8Array.of(0x05, 0x00);
}

/** @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} content @returns {Uint8Array} */
export function derOctetString(content) {
  return derEncode(0x04, content);
}

/** @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} content @param {number} [unused] @returns {Uint8Array} */
export function derBitString(content, unused = 0) {
  return derEncode(0x03, concatBytes(Uint8Array.of(unused & 0xff), content));
}

/** @param {bigint|Uint8Array|ArrayBuffer|ArrayBufferView|number[]} value @returns {Uint8Array} */
export function derInteger(value) {
  let body = bigIntToBytes(value);
  let start = 0;
  while (start < body.length - 1 && body[start] === 0) start++;
  body = body.subarray(start);
  if (body[0] & 0x80) body = concatBytes(Uint8Array.of(0), body);
  return derEncode(0x02, body);
}

/** @param {string} oid dotted-decimal OID @returns {Uint8Array} */
export function derOid(oid) {
  const arcs = String(oid).split('.').map((part) => {
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0) throw new Error(`derOid: invalid arc in "${oid}"`);
    return value;
  });
  if (arcs.length < 2) throw new Error(`derOid: invalid OID "${oid}"`);
  const out = [];
  let first = arcs[0] * 40 + arcs[1];
  for (let i = 2; i < arcs.length; i++) {
    let value = arcs[i];
    const chunk = [value & 0x7f];
    value = (value - (value & 0x7f)) / 128;
    while (value > 0) {
      chunk.unshift((value & 0x7f) | 0x80);
      value = (value - (value & 0x7f)) / 128;
    }
    out.push(...chunk);
  }
  const firstChunk = [first & 0x7f];
  first = (first - (first & 0x7f)) / 128;
  while (first > 0) {
    firstChunk.unshift((first & 0x7f) | 0x80);
    first = (first - (first & 0x7f)) / 128;
  }
  out.unshift(...firstChunk);
  return derEncode(0x06, Uint8Array.from(out));
}

/**
 * Read one DER TLV starting at `offset`.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} bytes
 * @param {number} [offset]
 * @returns {{tag: number, content: Uint8Array, end: number}}
 */
export function derRead(bytes, offset = 0) {
  const data = toBytes(bytes);
  if (offset < 0 || offset >= data.length) throw new Error('der: unexpected end of input');
  const tag = data[offset++];
  if (offset >= data.length) throw new Error('der: missing length');
  let length = data[offset++];
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count === 0) throw new Error('der: indefinite length is not allowed');
    if (count > 4) throw new Error('der: length too large');
    if (offset + count > data.length) throw new Error('der: truncated length');
    length = 0;
    for (let i = 0; i < count; i++) length = length * 256 + data[offset++];
  }
  if (offset + length > data.length) throw new Error('der: truncated content');
  return {
    tag,
    content: data.subarray(offset, offset + length),
    end: offset + length,
  };
}

/** @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} bytes @returns {object[]} */
export function derChildren(bytes) {
  const data = toBytes(bytes);
  const out = [];
  let offset = 0;
  while (offset < data.length) {
    const node = derRead(data, offset);
    out.push(node);
    offset = node.end;
  }
  return out;
}

/** @param {Uint8Array} node @param {number} tag @param {string} what @returns {Uint8Array} */
function expect(node, tag, what) {
  if (node.tag !== tag) throw new Error(`der: expected ${what} (tag ${tag})`);
  return node.content;
}

/** @param {Uint8Array} content @returns {string} */
function oidToString(content) {
  const data = toBytes(content);
  if (data.length === 0) throw new Error('der: empty OID');
  const arcs = [];
  let value = 0;
  for (let i = 0; i < data.length; i++) {
    value = value * 128 + (data[i] & 0x7f);
    if ((data[i] & 0x80) === 0) {
      if (arcs.length === 0) {
        const first = value < 80 ? (value < 40 ? 0 : 1) : 2;
        arcs.push(first, value - first * 40);
      } else {
        arcs.push(value);
      }
      value = 0;
    }
  }
  return arcs.join('.');
}

/**
 * Wrap DER bytes in a PEM block.
 * @param {string} label
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} der
 * @returns {string}
 */
export function pemEncode(label, der) {
  const encoded = base64Encode(der);
  const lines = [];
  for (let i = 0; i < encoded.length; i += 64) lines.push(encoded.slice(i, i + 64));
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

/**
 * Decode the first PEM block in `text`.
 * @param {string} text
 * @returns {{label: string, der: Uint8Array}}
 */
export function pemDecode(text) {
  const match = /-----BEGIN ([^-]+)-----([\s\S]*?)-----END \1-----/.exec(String(text));
  if (!match) throw new Error('pem: no block found');
  return { label: match[1], der: base64Decode(match[2]) };
}

/** @param {string|object} curve @returns {any} */
function curveOf(curve) {
  if (curve && typeof curve === 'object') return curve;
  const found = CURVES[String(curve).toLowerCase()];
  if (!found) throw new Error(`der: unsupported curve "${curve}"`);
  return found;
}

/** @param {string} oid @returns {any} */
function curveFromOid(oid) {
  const found = CURVE_BY_OID.get(oid);
  if (!found) throw new Error(`der: unsupported curve OID ${oid}`);
  return found;
}

// --------------------------------------------------------------- EC keys

/**
 * SEC1 `ECPrivateKey` DER.
 * @param {string|object} curve
 * @param {Uint8Array} privateKey
 * @returns {Uint8Array}
 */
export function encodeEcPrivateKey(curve, privateKey) {
  const c = curveOf(curve);
  const secret = toBytes(privateKey);
  if (secret.length !== c.size) throw new RangeError('der: EC private key must be 32 bytes');
  const publicKey = ecPublicKey(c, secret);
  return derSequence(
    derInteger(1n),
    derOctetString(secret),
    derEncode(0xa0, derOid(c.oid)),
    derEncode(0xa1, derBitString(publicKey)),
  );
}

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} der
 * @param {string|object} [fallbackCurve]
 * @returns {{curve: string, privateKey: Uint8Array, publicKey: Uint8Array}}
 */
export function decodeEcPrivateKey(der, fallbackCurve) {
  const sequence = derRead(der);
  const parts = derChildren(expect(sequence, 0x30, 'ECPrivateKey'));
  if (parts.length < 2) throw new Error('der: truncated ECPrivateKey');
  expect(parts[0], 0x02, 'version');
  const secret = toBytes(expect(parts[1], 0x04, 'privateKey'));
  let c = fallbackCurve == null ? null : curveOf(fallbackCurve);
  let publicKey;
  for (let i = 2; i < parts.length; i++) {
    if (parts[i].tag === 0xa0) {
      const parameter = derRead(parts[i].content);
      c = curveFromOid(oidToString(expect(parameter, 0x06, 'curve OID')));
    }
    if (parts[i].tag === 0xa1) {
      const bitString = derRead(parts[i].content);
      const bits = toBytes(expect(bitString, 0x03, 'publicKey bit string'));
      if (bits.length === 0 || bits[0] !== 0) throw new Error('der: invalid EC public key bit string');
      publicKey = bits.subarray(1);
    }
  }
  if (!c) throw new Error('der: ECPrivateKey is missing curve parameters');
  if (secret.length > c.size) throw new Error('der: EC private key is too long');
  const privateKey = bigIntToBytes(bytesToBigInt(secret), c.size);
  return {
    curve: c.id,
    privateKey,
    publicKey: publicKey == null ? ecPublicKey(c, privateKey) : Uint8Array.from(publicKey),
  };
}

/**
 * PKCS#8 `PrivateKeyInfo` for an EC key.
 * @param {string|object} curve
 * @param {Uint8Array} privateKey
 * @returns {Uint8Array}
 */
export function encodeEcPrivateKeyPkcs8(curve, privateKey) {
  const c = curveOf(curve);
  return derSequence(
    derInteger(0n),
    derSequence(derOid(EC_PUBLIC_KEY_OID), derOid(c.oid)),
    derOctetString(encodeEcPrivateKey(c, privateKey)),
  );
}

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} der
 * @returns {{curve: string, privateKey: Uint8Array, publicKey: Uint8Array}}
 */
export function decodeEcPrivateKeyPkcs8(der) {
  const sequence = derRead(der);
  const parts = derChildren(expect(sequence, 0x30, 'PrivateKeyInfo'));
  if (parts.length < 3) throw new Error('der: truncated PrivateKeyInfo');
  expect(parts[0], 0x02, 'version');
  const algorithm = derChildren(expect(parts[1], 0x30, 'AlgorithmIdentifier'));
  if (algorithm.length < 2 || oidToString(algorithm[0].content) !== EC_PUBLIC_KEY_OID) {
    throw new Error('der: not an EC PKCS#8 key');
  }
  const c = curveFromOid(oidToString(algorithm[1].content));
  const inner = toBytes(expect(parts[2], 0x04, 'privateKey'));
  return decodeEcPrivateKey(inner, c);
}

/**
 * SubjectPublicKeyInfo DER for an EC public key.
 * @param {string|object} curve
 * @param {Uint8Array} publicKey
 * @returns {Uint8Array}
 */
export function encodeEcPublicKey(curve, publicKey) {
  const c = curveOf(curve);
  return derSequence(
    derSequence(derOid(EC_PUBLIC_KEY_OID), derOid(c.oid)),
    derBitString(toBytes(publicKey)),
  );
}

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} der
 * @returns {{curve: string, publicKey: Uint8Array}}
 */
export function decodeEcPublicKey(der) {
  const sequence = derRead(der);
  const parts = derChildren(expect(sequence, 0x30, 'SubjectPublicKeyInfo'));
  if (parts.length < 2) throw new Error('der: truncated SubjectPublicKeyInfo');
  const algorithm = derChildren(expect(parts[0], 0x30, 'AlgorithmIdentifier'));
  if (algorithm.length < 2 || oidToString(algorithm[0].content) !== EC_PUBLIC_KEY_OID) {
    throw new Error('der: not an EC public key');
  }
  const c = curveFromOid(oidToString(algorithm[1].content));
  const bits = toBytes(expect(parts[1], 0x03, 'subjectPublicKey'));
  if (bits.length === 0 || bits[0] !== 0) throw new Error('der: invalid public key bit string');
  return { curve: c.id, publicKey: Uint8Array.from(bits.subarray(1)) };
}

// ------------------------------------------------------------ Ed25519/X25519

/** @param {string} oid @param {Uint8Array} key @returns {Uint8Array} */
function encodeMontgomeryPrivateKey(oid, key) {
  return derSequence(
    derInteger(0n),
    derSequence(derOid(oid)),
    derOctetString(derOctetString(toBytes(key))),
  );
}

/** @param {Uint8Array} der @param {string} oid @returns {Uint8Array} */
function decodeMontgomeryPrivateKey(der, oid) {
  const sequence = derRead(der);
  const parts = derChildren(expect(sequence, 0x30, 'PrivateKeyInfo'));
  if (parts.length < 3) throw new Error('der: truncated PrivateKeyInfo');
  expect(parts[0], 0x02, 'version');
  const algorithm = derChildren(expect(parts[1], 0x30, 'AlgorithmIdentifier'));
  if (algorithm.length < 1 || oidToString(algorithm[0].content) !== oid) {
    throw new Error('der: unexpected private key algorithm');
  }
  const inner = derRead(expect(parts[2], 0x04, 'privateKey'));
  const key = toBytes(expect(inner, 0x04, 'curve private key'));
  if (key.length !== 32) throw new Error('der: curve25519 private key must be 32 bytes');
  return Uint8Array.from(key);
}

/** @param {string} oid @param {Uint8Array} key @returns {Uint8Array} */
function encodeMontgomeryPublicKey(oid, key) {
  return derSequence(
    derSequence(derOid(oid)),
    derBitString(toBytes(key)),
  );
}

/** @param {Uint8Array} der @param {string} oid @returns {Uint8Array} */
function decodeMontgomeryPublicKey(der, oid) {
  const sequence = derRead(der);
  const parts = derChildren(expect(sequence, 0x30, 'SubjectPublicKeyInfo'));
  if (parts.length < 2) throw new Error('der: truncated SubjectPublicKeyInfo');
  const algorithm = derChildren(expect(parts[0], 0x30, 'AlgorithmIdentifier'));
  if (algorithm.length < 1 || oidToString(algorithm[0].content) !== oid) {
    throw new Error('der: unexpected public key algorithm');
  }
  const bits = toBytes(expect(parts[1], 0x03, 'subjectPublicKey'));
  const key = bits.subarray(1);
  if (key.length !== 32) throw new Error('der: curve25519 public key must be 32 bytes');
  return Uint8Array.from(key);
}

/** @param {Uint8Array} seed @returns {Uint8Array} */
export function encodeEd25519PrivateKey(seed) {
  return encodeMontgomeryPrivateKey(ED25519_OID, seed);
}

/** @param {Uint8Array} der @returns {Uint8Array} */
export function decodeEd25519PrivateKey(der) {
  return decodeMontgomeryPrivateKey(der, ED25519_OID);
}

/** @param {Uint8Array} publicKey @returns {Uint8Array} */
export function encodeEd25519PublicKey(publicKey) {
  return encodeMontgomeryPublicKey(ED25519_OID, publicKey);
}

/** @param {Uint8Array} der @returns {Uint8Array} */
export function decodeEd25519PublicKey(der) {
  return decodeMontgomeryPublicKey(der, ED25519_OID);
}

/** @param {Uint8Array} scalar @returns {Uint8Array} */
export function encodeX25519PrivateKey(scalar) {
  return encodeMontgomeryPrivateKey(X25519_OID, scalar);
}

/** @param {Uint8Array} der @returns {Uint8Array} */
export function decodeX25519PrivateKey(der) {
  return decodeMontgomeryPrivateKey(der, X25519_OID);
}

/** @param {Uint8Array} publicKey @returns {Uint8Array} */
export function encodeX25519PublicKey(publicKey) {
  return encodeMontgomeryPublicKey(X25519_OID, publicKey);
}

/** @param {Uint8Array} der @returns {Uint8Array} */
export function decodeX25519PublicKey(der) {
  return decodeMontgomeryPublicKey(der, X25519_OID);
}

// --------------------------------------------------------------- RSA keys

/**
 * PKCS#1 `RSAPublicKey` DER.
 * @param {{n: bigint, e: bigint}} key
 * @returns {Uint8Array}
 */
export function encodeRsaPublicKey(key) {
  return derSequence(derInteger(key.n), derInteger(key.e));
}

/** @param {Uint8Array} der @returns {{n: bigint, e: bigint}} */
export function decodeRsaPublicKey(der) {
  const sequence = derRead(der);
  const parts = derChildren(expect(sequence, 0x30, 'RSAPublicKey'));
  if (parts.length < 2) throw new Error('der: truncated RSAPublicKey');
  return {
    n: bytesToBigInt(expect(parts[0], 0x02, 'modulus')),
    e: bytesToBigInt(expect(parts[1], 0x02, 'publicExponent')),
  };
}

/**
 * PKCS#1 `RSAPrivateKey` DER with CRT parameters.
 * @param {{n: bigint, e: bigint, d: bigint, p: bigint, q: bigint, dp: bigint, dq: bigint, qInv: bigint}} key
 * @returns {Uint8Array}
 */
export function encodeRsaPrivateKey(key) {
  return derSequence(
    derInteger(0n),
    derInteger(key.n),
    derInteger(key.e),
    derInteger(key.d),
    derInteger(key.p),
    derInteger(key.q),
    derInteger(key.dp),
    derInteger(key.dq),
    derInteger(key.qInv),
  );
}

/**
 * @param {Uint8Array} der
 * @returns {{n: bigint, e: bigint, d: bigint, p: bigint, q: bigint, dp: bigint, dq: bigint, qInv: bigint}}
 */
export function decodeRsaPrivateKey(der) {
  const sequence = derRead(der);
  const parts = derChildren(expect(sequence, 0x30, 'RSAPrivateKey'));
  if (parts.length < 9) throw new Error('der: truncated RSAPrivateKey');
  const names = ['version', 'n', 'e', 'd', 'p', 'q', 'dp', 'dq', 'qInv'];
  const numbers = {};
  for (let i = 0; i < names.length; i++) {
    numbers[names[i]] = bytesToBigInt(expect(parts[i], 0x02, names[i]));
  }
  return {
    n: numbers.n,
    e: numbers.e,
    d: numbers.d,
    p: numbers.p,
    q: numbers.q,
    dp: numbers.dp,
    dq: numbers.dq,
    qInv: numbers.qInv,
  };
}

/**
 * SubjectPublicKeyInfo DER for an RSA public key.
 * @param {{n: bigint, e: bigint}} key
 * @returns {Uint8Array}
 */
export function encodeRsaPublicKeySpki(key) {
  return derSequence(
    derSequence(derOid(RSA_OID), derNull()),
    derBitString(encodeRsaPublicKey(key)),
  );
}

/** @param {Uint8Array} der @returns {{n: bigint, e: bigint}} */
export function decodeRsaPublicKeySpki(der) {
  const sequence = derRead(der);
  const parts = derChildren(expect(sequence, 0x30, 'SubjectPublicKeyInfo'));
  if (parts.length < 2) throw new Error('der: truncated SubjectPublicKeyInfo');
  const algorithm = derChildren(expect(parts[0], 0x30, 'AlgorithmIdentifier'));
  if (algorithm.length < 1 || oidToString(algorithm[0].content) !== RSA_OID) {
    throw new Error('der: not an RSA public key');
  }
  const bits = toBytes(expect(parts[1], 0x03, 'subjectPublicKey'));
  if (bits.length === 0 || bits[0] !== 0) throw new Error('der: invalid public key bit string');
  return decodeRsaPublicKey(bits.subarray(1));
}

/**
 * PKCS#8 DER for an RSA private key.
 * @param {object} key
 * @returns {Uint8Array}
 */
export function encodeRsaPrivateKeyPkcs8(key) {
  return derSequence(
    derInteger(0n),
    derSequence(derOid(RSA_OID), derNull()),
    derOctetString(encodeRsaPrivateKey(key)),
  );
}

/** @param {Uint8Array} der @returns {object} */
export function decodeRsaPrivateKeyPkcs8(der) {
  const sequence = derRead(der);
  const parts = derChildren(expect(sequence, 0x30, 'PrivateKeyInfo'));
  if (parts.length < 3) throw new Error('der: truncated PrivateKeyInfo');
  const algorithm = derChildren(expect(parts[1], 0x30, 'AlgorithmIdentifier'));
  if (algorithm.length < 1 || oidToString(algorithm[0].content) !== RSA_OID) {
    throw new Error('der: not an RSA PKCS#8 key');
  }
  return decodeRsaPrivateKey(toBytes(expect(parts[2], 0x04, 'privateKey')));
}

// ------------------------------------------------------- ECDSA signatures

/**
 * Encode a fixed-width `R || S` signature as DER.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} signature
 * @returns {Uint8Array}
 */
export function encodeEcdsaSignature(signature) {
  const data = toBytes(signature);
  if (data.length === 0 || data.length % 2 !== 0) {
    throw new RangeError('der: ECDSA signature must have an even length');
  }
  const half = data.length / 2;
  return derSequence(
    derInteger(bytesToBigInt(data.subarray(0, half))),
    derInteger(bytesToBigInt(data.subarray(half))),
  );
}

/**
 * Decode a DER ECDSA signature to fixed-width `R || S`.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} der
 * @param {number} [size] component width in bytes, defaults to 32
 * @returns {Uint8Array}
 */
export function decodeEcdsaSignature(der, size = 32) {
  const sequence = derRead(der);
  const parts = derChildren(expect(sequence, 0x30, 'ECDSA signature'));
  if (parts.length !== 2) throw new Error('der: ECDSA signature must have two integers');
  const r = bytesToBigInt(expect(parts[0], 0x02, 'r'));
  const s = bytesToBigInt(expect(parts[1], 0x02, 's'));
  return concatBytes(bigIntToBytes(r, size), bigIntToBytes(s, size));
}

export {
  EC_PUBLIC_KEY_OID, ED25519_OID, RSA_OID, X25519_OID,
};
