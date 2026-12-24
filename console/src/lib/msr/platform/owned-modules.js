/**
 * Owned builtin module names.
 *
 * This is the portable half of the `require()` table: it names only modules
 * that are computed from bytes in the address space, so a browser can load it
 * without a machine capability. Native-backed names (`fs`, `os`, `net`,
 * `child_process`, `worker_threads`) are registered by
 * `lib/platform/native-modules.ms`, which is imported only by the machine adapter.
 *
 * The facades keep the familiar Node-shaped contracts where those are stable
 * (`crypto.createHash`, `zlib.gzipSync`, `path.join`, `stream.Readable`) and
 * expose the owned implementation underneath. Importing this module has no
 * side effect; call {@link installOwnedModules} to fill the registry.
 */

import * as nodeCrypto from './crypto.js';
import * as nodeZlib from './zlib.js';
import * as nodeBuffer from './buffer.js';
import * as nodePath from './path.js';
import * as nodeUrl from './url.js';
import * as nodeStream from '../runtime/pipe.js';
import * as datagram from '../stdlib/dgram.js';
import { OwnedProcess } from '../runtime/process.js';
import {
  createRequire,
  moduleIds,
  registerFactory,
  registerModule,
} from '../runtime/require.js';
import assert from './assert.js';
import {
  base64Decode,
  base64Encode,
  bytesToHex,
  toBytes,
  utf8Encode,
} from '../stdlib/bytes.js';
import {
  hkdf,
  pbkdf2,
  randomBytes as entropy,
  timingSafeEqual,
} from '../stdlib/crypto.js';
import { randomBigInt } from '../stdlib/random.js';

/** @param {number} length @returns {import('./buffer.js').ByteBuffer} */
function randomBytes(length) {
  const size = Number(length);
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new RangeError('randomBytes: size must be a non-negative integer');
  }
  return nodeBuffer.ByteBuffer.from(entropy(size));
}

/**
 * Fill a typed array from the host entropy capability.
 * @param {ArrayBufferView} view
 * @returns {ArrayBufferView}
 */
function getRandomValues(view) {
  const target = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  target.set(entropy(target.length));
  return view;
}

/**
 * @param {ArrayBufferView} buffer
 * @param {number} [offset]
 * @param {number} [size]
 * @returns {ArrayBufferView}
 */
function randomFillSync(buffer, offset = 0, size = buffer.byteLength - offset) {
  const target = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  target.set(entropy(Number(size) >>> 0), Number(offset) >>> 0);
  return buffer;
}

/**
 * Uniform integer in `[min, max)`, matching Node's `randomInt` bounds.
 * @param {number} min
 * @param {number} [max]
 * @returns {number}
 */
function randomInt(min, max) {
  let low = Number(min);
  let high = max === undefined ? 0 : Number(max);
  if (max === undefined) {
    high = low;
    low = 0;
  }
  if (!Number.isSafeInteger(low) || !Number.isSafeInteger(high) || high <= low) {
    throw new RangeError('randomInt: invalid range');
  }
  const span = high - low;
  if (span > 2 ** 48) throw new RangeError('randomInt: range exceeds 2^48');
  return low + Number(randomBigInt(BigInt(span)));
}

/** RFC 4122 version-4 UUID. @returns {string} */
function randomUUID() {
  const bytes = entropy(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytesToHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-` +
    `${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** @param {any} value @returns {Uint8Array} */
function bytesArg(value) {
  return typeof value === 'string' ? utf8Encode(value) : toBytes(value);
}

/**
 * Node argument order on top of the owned HKDF/PBKDF2 implementations.
 * @param {any} password @param {any} salt @param {number} iterations
 * @param {number} keylen @param {string} [digest]
 * @returns {import('./buffer.js').ByteBuffer}
 */
function pbkdf2Sync(password, salt, iterations, keylen, digest = 'sha1') {
  return nodeBuffer.ByteBuffer.from(
    pbkdf2(digest, bytesArg(password), bytesArg(salt), iterations, keylen));
}

/**
 * @param {string} digest @param {any} ikm @param {any} salt @param {any} info
 * @param {number} keylen
 * @returns {import('./buffer.js').ByteBuffer}
 */
function hkdfSync(digest, ikm, salt, info, keylen) {
  return nodeBuffer.ByteBuffer.from(
    hkdf(digest, bytesArg(ikm), bytesArg(salt), bytesArg(info), keylen));
}

/**
 * Decode base64 to a latin1 string, the way Node's `atob` does.
 * @param {string} text
 * @returns {string}
 */
function atob(text) {
  const bytes = base64Decode(String(text));
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

/**
 * Encode a latin1 string as base64, the way Node's `btoa` does.
 * @param {string} text
 * @returns {string}
 */
function btoa(text) {
  const value = String(text);
  const bytes = new Uint8Array(value.length);
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code > 0xff) throw new TypeError('btoa: the string contains a code point above 255');
    bytes[i] = code;
  }
  return base64Encode(bytes);
}

const crypto = {
  Hash: nodeCrypto.Hash,
  Hmac: nodeCrypto.Hmac,
  createHash: nodeCrypto.createHash,
  createHmac: nodeCrypto.createHmac,
  getRandomValues,
  randomBytes,
  randomFillSync,
  randomInt,
  randomUUID,
  pbkdf2Sync,
  hkdfSync,
  timingSafeEqual,
  subtle: globalThis.crypto && globalThis.crypto.subtle
    ? globalThis.crypto.subtle
    : undefined,
};

const buffer = {
  ...nodeBuffer,
  atob,
  btoa,
  kMaxLength: 0x7fffffff,
  constants: { MAX_LENGTH: 0x7fffffff, MAX_STRING_LENGTH: 0x7fffffff },
};

const url = {
  fileURLToPath: nodeUrl.fileURLToPath,
  pathToFileURL: nodeUrl.pathToFileURL,
  URL: globalThis.URL,
  URLSearchParams: globalThis.URLSearchParams,
};

const events = {
  EventEmitter: nodeStream.EventEmitter,
  default: nodeStream.EventEmitter,
};

/** A process record exists even before `installProcess` runs. */
let standaloneProcess = null;

let installed = false;

/**
 * Register the portable builtin names. Idempotent; safe to call from both the
 * browser entry and the native adapter.
 * @returns {boolean} whether this call installed the table
 */
export function installOwnedModules() {
  if (installed) return false;
  installed = true;

  registerModule('assert', assert);
  registerModule('buffer', buffer);
  registerModule('crypto', crypto);
  registerModule('dgram', datagram);
  registerModule('events', events);
  registerModule('path', nodePath);
  registerModule('stream', nodeStream);
  registerModule('url', url);
  registerModule('zlib', nodeZlib);

  registerFactory('module', () => ({
    createRequire,
    builtinModules: moduleIds(),
  }));

  registerFactory('process', () => {
    if (globalThis.process) return globalThis.process;
    if (!standaloneProcess) standaloneProcess = new OwnedProcess({ argv: [] });
    return standaloneProcess;
  });

  return true;
}

/**
 * The names this module registers. Exposed for the native adapter, which reports
 * the complete `builtinModules` list after adding its own.
 * @returns {string[]}
 */
export function ownedModuleIds() {
  return [
    'assert', 'buffer', 'crypto', 'dgram', 'events', 'module', 'path',
    'process', 'stream', 'url', 'zlib',
  ];
}
