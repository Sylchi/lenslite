/**
 * Freestanding runtime for generated AArch64 Linux binaries.
 *
 * The routine bodies live in `../lang/runtime-shared.js`; this module supplies
 * the AArch64 encoder namespace and the two raw instructions the shared body
 * cannot express through the pseudo-op API. Raw Linux syscalls only (no libc):
 * write(2) is x8=64, exit(2) is x8=93. Every routine follows the AAPCS64
 * register convention so generated code can call it like a C function.
 */

import * as enc from './encode.js';
import { emitUefiRuntime } from './uefi.js';
import { emitRuntimeShared } from '../lang/runtime-shared.js';

/**
 * Emit the runtime into an Asm instance.
 * @param {import('./encode.js').Asm} a
 * @param {undefined} [zmmFlagAddr] accepted for x86 signature parity
 * @param {number} [heapMetaAddr]
 * @param {number} [freeAddr]
 * @param {{uefi?:boolean, uart?:boolean, systemTableAddr?:number,
 *   imageHandleAddr?:number, stateAddr?:number, documentAddr?:number,
 *   documentCap?:number}} [runtime]
 * @returns {void}
 */
export function emitRuntime(a, zmmFlagAddr, heapMetaAddr, freeAddr, runtime = {}) {
  return emitRuntimeShared(a, zmmFlagAddr, heapMetaAddr, freeAddr, runtime, enc, {
    brRaw: () => 0xd61f0120,        // br x9
    breakRaw: () => 0xd4200000,     // brk #0
    uefiRuntime: (asm, h) => emitUefiRuntime(asm, h),
  });
}
