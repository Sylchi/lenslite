/**
 * Flatten a MIR global initializer into a little-endian byte image.
 *
 * Back ends that emit a raw data blob (PTX `.b8` arrays, SPIR-V byte arrays)
 * share this. Pointer/function initializers are rejected: a raw byte image
 * cannot carry a relocation, and silently emitting zero would turn a vtable
 * into null function pointers.
 *
 * This module is portable and performs no I/O.
 */

import { initializableFields, typeWidth } from './types.js';
import { MirCodegenError } from '../errors.js';

/** UTF-8 bytes without a Buffer global. @param {string} s @returns {Uint8Array} */
export function utf8Bytes(s) {
  const out = [];
  for (const ch of String(s)) {
    let cp = ch.codePointAt(0);
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      cp -= 0x10000;
      out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    }
  }
  return new Uint8Array(out);
}

/**
 * @param {any} init @param {any} type @param {number} width
 * @param {string} backEnd label used in error messages
 * @returns {Uint8Array}
 */
export function flattenInitializer(init, type, width, backEnd = 'ir') {
  const buf = new Uint8Array(Math.max(1, width));
  const write = (value, off, bytes) => {
    const v = BigInt.asUintN(64, BigInt(value ?? 0));
    for (let i = 0; i < bytes && off + i < buf.length; i++) {
      buf[off + i] = Number((v >> BigInt(8 * i)) & 0xffn);
    }
  };
  const emit = (init, type, off) => {
    const kind = init?.kind ?? 'zero';
    switch (kind) {
      case 'zero':
        return;
      case 'int':
        write(init.value, off, Math.min(8, typeWidth(type || { kind: 'i64' })));
        return;
      case 'float': {
        const view = new DataView(new ArrayBuffer(8));
        if (type && type.kind === 'f32') view.setFloat32(0, Number(init.value ?? 0), true);
        else view.setFloat64(0, Number(init.value ?? 0), true);
        const n = Math.min(typeWidth(type || { kind: 'f64' }), 8);
        for (let i = 0; i < n; i++) buf[off + i] = view.getUint8(i);
        return;
      }
      case 'bytes': {
        const bytes = utf8Bytes(String(init.value || ''));
        for (let i = 0; i < bytes.length && off + i < buf.length; i++) {
          buf[off + i] = bytes[i];
        }
        return;
      }
      case 'array':
        (init.elems || []).forEach((e, i) => emit(e, type.elem, off + i * typeWidth(type.elem)));
        return;
      case 'struct': {
        const slots = initializableFields(type);
        slots.forEach((f, i) => emit((init.elems || [])[i], f.type, off + f.offset));
        return;
      }
      case 'addr': case 'func':
        throw new MirCodegenError(
          `${backEnd} codegen: global initializer contains a pointer/function ` +
          'reference; raw data blobs cannot carry a relocation');
      default:
        throw new MirCodegenError(
          `${backEnd} codegen: bad initializer '${kind}'`);
    }
  };
  emit(init, type, 0);
  return buf;
}

/**
 * Flatten a global initializer to a byte image, used by the native and wasm
 * data segments and to recover literal printf formats.
 * @param {any} g
 * @returns {Uint8Array|null}
 */
export function globalByteValue(g) {
  if (g && g.kind === 'bytes') {
    const s = utf8Bytes(g.bytes || '');
    const out = new Uint8Array(Math.max(1, g.count || (s.length + 1)));
    out.set(s.subarray(0, out.length));
    return out;
  }
  const init = g && g.init;
  if (!init) return new Uint8Array(1);
  if (init.kind === 'bytes') {
    const s = utf8Bytes(init.value || '');
    const out = new Uint8Array(s.length + 1);
    out.set(s);
    return out;
  }
  if (init.kind === 'array') {
    const elem = g.type && g.type.elem ? g.type.elem : { kind: 'i8' };
    if (typeWidth(elem) !== 1) return null;
    const out = new Uint8Array(init.elems.length);
    init.elems.forEach((e, i) => {
      if (e.kind === 'int') out[i] = Number(e.value) & 0xff;
    });
    return out;
  }
  if (init.kind === 'zero') return new Uint8Array(1);
  return null;
}
