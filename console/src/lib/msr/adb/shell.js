/**
 * ADB shell protocol v2.
 *
 * `shell,v2,raw:<command>` wraps stdout, stderr and the exit status in framed
 * packets inside the ADB stream:
 *
 *   id (1 byte), little-endian length (4 bytes), payload
 *
 * Without this framing `shell:` only returns merged output and no exit code.
 * The parser is incremental because one protocol packet can span several ADB
 * WRTE packets.
 */

import { utf8Encode } from '../stdlib/bytes.js';
import { AdbError, readU32, writeU32 } from './protocol.js';

export const SHELL_PACKET = Object.freeze({
  STDIN: 0,
  STDOUT: 1,
  STDERR: 2,
  EXIT: 3,
  CLOSE_STDIN: 4,
  WINDOW_SIZE_CHANGE: 5,
  INVALID: 255,
});

/**
 * Encode one shell protocol packet.
 * @param {number} id
 * @param {Uint8Array|string} [payload]
 * @returns {Uint8Array}
 */
export function encodeShellPacket(id, payload = new Uint8Array(0)) {
  const data = typeof payload === 'string' ? utf8Encode(payload) : payload;
  const out = new Uint8Array(5 + data.length);
  out[0] = id & 0xff;
  writeU32(out, 1, data.length);
  out.set(data, 5);
  return out;
}

/**
 * Incremental shell-protocol parser.
 * @returns {{push: (chunk: Uint8Array) => {id: number, data: Uint8Array}[],
 *   finish: () => boolean, pending: number}}
 */
export function createShellParser() {
  let buffer = new Uint8Array(0);
  return {
    push(chunk) {
      if (chunk.length === 0) return [];
      const merged = new Uint8Array(buffer.length + chunk.length);
      merged.set(buffer, 0);
      merged.set(chunk, buffer.length);
      buffer = merged;
      const packets = [];
      let offset = 0;
      while (buffer.length - offset >= 5) {
        const id = buffer[offset];
        const length = readU32(buffer, offset + 1);
        if (length > 16 * 1024 * 1024) {
          throw new AdbError(`shell packet length ${length} is implausible`);
        }
        if (buffer.length - offset < 5 + length) break;
        packets.push({ id, data: buffer.slice(offset + 5, offset + 5 + length) });
        offset += 5 + length;
      }
      if (offset > 0) buffer = buffer.slice(offset);
      return packets;
    },
    finish() {
      return buffer.length === 0;
    },
    get pending() {
      return buffer.length;
    },
  };
}

/**
 * Parse a complete shell-protocol byte string.
 * @param {Uint8Array} bytes
 * @returns {{stdout: Uint8Array, stderr: Uint8Array, exitCode: number|null}}
 */
export function parseShellPackets(bytes) {
  const parser = createShellParser();
  const packets = parser.push(bytes);
  if (!parser.finish()) throw new AdbError('truncated shell protocol packet');
  const stdout = [];
  const stderr = [];
  let exitCode = null;
  for (const packet of packets) {
    if (packet.id === SHELL_PACKET.STDOUT) stdout.push(packet.data);
    else if (packet.id === SHELL_PACKET.STDERR) stderr.push(packet.data);
    else if (packet.id === SHELL_PACKET.EXIT && packet.data.length > 0) {
      exitCode = packet.data[0];
    }
  }
  return {
    stdout: concat(stdout),
    stderr: concat(stderr),
    exitCode,
  };
}

/** @param {Uint8Array[]} parts @returns {Uint8Array} */
function concat(parts) {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** @param {string} command @returns {string} */
export function shellV2Service(command) {
  return `shell,v2,raw:${command}`;
}

/** @param {string} command @returns {string} */
export function shellService(command) {
  return `shell:${command}`;
}

/** @param {string} command @returns {string} */
export function execService(command) {
  return `exec:${command}`;
}
