/**
 * Direct memory.
 *
 * JavaScript owns its address space through these calls. `alloc` returns a
 * `Uint8Array` backed by malloc; the GC releases it, and `free` releases it
 * immediately by detaching the view. `map` returns a readable, writable and
 * optionally executable mapping. `view` wraps an existing address without
 * taking ownership, which is what pointer arithmetic and foreign structures
 * need.
 *
 * Every operation is a byte operation; there is no hidden object model and no
 * required alignment. The little-endian and big-endian readers/writers are the
 * same primitive with a byte swap, so a caller can describe any on-disk or
 * in-memory layout without asking the runtime what machine it is on.
 */

const EMPTY = new Uint8Array(0);

/** @param {number} size @param {boolean} [exec] */
function mapOptions(size, exec) {
  return { size: Number(size), exec: !!exec };
}

/**
 * @param {any} raw the `__msr_mem` bridge
 * @returns {any|null}
 */
export function createMemory(raw) {
  if (!raw) return null;

  /** @param {any} value @returns {number} */
  function address(value) {
    if (value && typeof value === 'object') return raw.addressOf(value);
    return Number(value);
  }

  /** @param {any} value @param {number} offset @returns {number} */
  function at(value, offset = 0) {
    return address(value) + Number(offset);
  }

  function read8(value, offset, signed) {
    return raw.read(at(value, offset), 1, signed, 0);
  }
  function read16(value, offset, signed) {
    return raw.read(at(value, offset), 2, signed, 0);
  }
  function read32(value, offset, signed) {
    return raw.read(at(value, offset), 4, signed, 0);
  }
  function read64(value, offset, signed) {
    const bits = raw.read(at(value, offset), 8, signed, 0);
    return signed ? BigInt.asIntN(64, bits) : BigInt.asUintN(64, bits);
  }
  function writeN(value, offset, size, data) {
    return raw.write(at(value, offset), BigInt(data), size, 0);
  }

  /** @param {any} value @param {number} offset @param {number} size */
  function swap(value, offset, size) {
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i++) bytes[i] = raw.read(at(value, offset) + i, 1, false, 0);
    return bytes;
  }

  function readBig(value, offset, size, signed) {
    let result = 0n;
    for (let i = 0; i < size; i++) {
      result = (result << 8n) | BigInt(raw.read(at(value, offset) + i, 1, false, 0));
    }
    return signed ? BigInt.asIntN(size * 8, result) : result;
  }

  function writeBig(value, offset, size, data) {
    let rest = BigInt.asUintN(size * 8, BigInt(data));
    for (let i = size - 1; i >= 0; i--) {
      raw.write(at(value, offset) + i, Number(rest & 0xffn), 1, 0);
      rest >>= 8n;
    }
    return true;
  }

  return {
    /* ---------------------------------------------------------- lifetime */
    /** @param {number} size @returns {Uint8Array} */
    alloc(size) {
      return raw.alloc(Number(size));
    },
    /** @param {number} count @param {number} [size] @returns {Uint8Array} */
    calloc(count, size = 1) {
      const bytes = raw.alloc(Number(count) * Number(size));
      bytes.fill(0);
      return bytes;
    },
    /** @param {any} view */
    free(view) {
      return raw.free(view);
    },
    /** @param {any} view @returns {number} */
    addressOf(view) {
      return raw.addressOf(view);
    },
    /** @param {any} view @returns {number} */
    ptr(view) {
      return raw.addressOf(view);
    },
    /** @param {number|bigint} address @param {number} length @returns {Uint8Array} */
    view(address, length) {
      return raw.view(Number(address), Number(length));
    },
    /** @param {number} size @param {boolean} [exec] @returns {Uint8Array} */
    map(size, exec = false) {
      return raw.map(mapOptions(size, exec).size, !!exec);
    },
    /** @param {any} view */
    unmap(view) {
      return raw.free(view);
    },
    /**
     * Copy bytes into an unnamed file and return `{fd, path, size}`. `path`
     * is `/proc/self/fd/<fd>`, so a child can exec or open the image without a
     * directory entry. Release the descriptor with `release(fd)` when done.
     * @param {Uint8Array|ArrayBuffer} bytes
     * @param {string} [name]
     * @returns {{fd: number, path: string, size: number}}
     */
    image(bytes, name = 'msr-image') {
      if (typeof raw.image !== 'function') {
        throw new Error('mem.image is not available in this runtime');
      }
      return raw.image(bytes, name);
    },
    /** @param {number} fd @returns {boolean} */
    release(fd) {
      return raw.release(Number(fd));
    },
    /**
     * Enter machine code at `address` or at the start of a typed array.
     * Integer arguments use the platform calling convention; the result is
     * the function's int64 return value.
     *
     * @param {any} address
     * @param {...(number|bigint)} args
     * @returns {number}
     */
    call(address, ...args) {
      return raw.call(address, ...args);
    },
    /** @param {any} Type @param {number} count @returns {any} */
    allocTyped(Type, count) {
      const bytes = raw.alloc(Number(count) * Type.BYTES_PER_ELEMENT);
      return new Type(bytes.buffer, bytes.byteOffset, Number(count));
    },

    /* ------------------------------------------------------------- bytes */
    /** @param {any} value @param {number} [offset] */
    readU8(value, offset) { return read8(value, offset, false); },
    /** @param {any} value @param {number} [offset] */
    readI8(value, offset) { return read8(value, offset, true); },
    /** @param {any} value @param {number} [offset] */
    readU16LE(value, offset) { return read16(value, offset, false); },
    /** @param {any} value @param {number} [offset] */
    readI16LE(value, offset) { return read16(value, offset, true); },
    /** @param {any} value @param {number} [offset] */
    readU32LE(value, offset) { return read32(value, offset, false); },
    /** @param {any} value @param {number} [offset] */
    readI32LE(value, offset) { return read32(value, offset, true); },
    /** @param {any} value @param {number} [offset] */
    readU64LE(value, offset) { return read64(value, offset, false); },
    /** @param {any} value @param {number} [offset] */
    readI64LE(value, offset) { return read64(value, offset, true); },
    /** @param {any} value @param {number} [offset] */
    readU16BE(value, offset) { return Number(readBig(value, offset, 2, false)); },
    /** @param {any} value @param {number} [offset] */
    readI16BE(value, offset) { return Number(readBig(value, offset, 2, true)); },
    /** @param {any} value @param {number} [offset] */
    readU32BE(value, offset) { return Number(readBig(value, offset, 4, false)); },
    /** @param {any} value @param {number} [offset] */
    readI32BE(value, offset) { return Number(readBig(value, offset, 4, true)); },
    /** @param {any} value @param {number} [offset] */
    readU64BE(value, offset) { return readBig(value, offset, 8, false); },
    /** @param {any} value @param {number} [offset] */
    readI64BE(value, offset) { return readBig(value, offset, 8, true); },

    /** @param {any} value @param {number} data @param {number} [offset] */
    writeU8(value, data, offset) { return writeN(value, offset, 1, data); },
    /** @param {any} value @param {number} data @param {number} [offset] */
    writeI8(value, data, offset) { return writeN(value, offset, 1, data); },
    /** @param {any} value @param {number} data @param {number} [offset] */
    writeU16LE(value, data, offset) { return writeN(value, offset, 2, data); },
    /** @param {any} value @param {number} data @param {number} [offset] */
    writeI16LE(value, data, offset) { return writeN(value, offset, 2, data); },
    /** @param {any} value @param {number} data @param {number} [offset] */
    writeU32LE(value, data, offset) { return writeN(value, offset, 4, data); },
    /** @param {any} value @param {number} data @param {number} [offset] */
    writeI32LE(value, data, offset) { return writeN(value, offset, 4, data); },
    /** @param {any} value @param {bigint|number} data @param {number} [offset] */
    writeU64LE(value, data, offset) { return writeN(value, offset, 8, data); },
    /** @param {any} value @param {bigint|number} data @param {number} [offset] */
    writeI64LE(value, data, offset) { return writeN(value, offset, 8, data); },
    /** @param {any} value @param {number} data @param {number} [offset] */
    writeU16BE(value, data, offset) { return writeBig(value, offset, 2, data); },
    /** @param {any} value @param {number} data @param {number} [offset] */
    writeI16BE(value, data, offset) { return writeBig(value, offset, 2, data); },
    /** @param {any} value @param {number} data @param {number} [offset] */
    writeU32BE(value, data, offset) { return writeBig(value, offset, 4, data); },
    /** @param {any} value @param {number} data @param {number} [offset] */
    writeI32BE(value, data, offset) { return writeBig(value, offset, 4, data); },
    /** @param {any} value @param {bigint|number} data @param {number} [offset] */
    writeU64BE(value, data, offset) { return writeBig(value, offset, 8, data); },
    /** @param {any} value @param {bigint|number} data @param {number} [offset] */
    writeI64BE(value, data, offset) { return writeBig(value, offset, 8, data); },

    /* --------------------------------------------------------- bulk bytes */
    /** @param {any} destination @param {any} source @param {number} length */
    copy(destination, source, length) {
      return raw.copy(destination, source, Number(length));
    },
    /** @param {any} destination @param {number} value @param {number} length */
    fill(destination, value, length) {
      return raw.fill(destination, Number(value), Number(length));
    },
    /** @param {any} left @param {any} right @param {number} length */
    compare(left, right, length) {
      return raw.compare(left, right, Number(length));
    },
    /** @param {any} value @param {number} [max] @returns {string} */
    readCString(value, max = 0) {
      return raw.readCString(value, Number(max));
    },
    /** @param {any} value @param {string} text @param {number} [max] @returns {number} */
    writeCString(value, text, max) {
      return raw.writeCString(value, String(text), Number(max || 0));
    },
    /** @param {Uint8Array|ArrayBuffer} value @returns {Uint8Array} */
    bytes(value) {
      if (value instanceof Uint8Array) return value;
      if (value && value.buffer) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      return new Uint8Array(value || EMPTY);
    },

    /* ----------------------------------------------------------- facts */
    info() { return raw.info(); },
    randomBytes(size) { return raw.randomBytes(Number(size)); },
    now() { return raw.now(); },
    monotonic() { return raw.monotonic(); },
    sleep(ms) { return raw.sleep(Number(ms)); },
    pid() { return raw.pid(); },
    ppid() { return raw.ppid(); },
    uptime() { return raw.uptime(); },
    totalmem() { return raw.totalmem(); },
    freemem() { return raw.freemem(); },
    getenv(name) { return raw.getenv(String(name)); },
    setenv(name, value) { return raw.setenv(String(name), String(value)); },
    unsetenv(name) { return raw.unsetenv(String(name)); },
  };
}
