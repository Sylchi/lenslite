/**
 * Freestanding runtime for generated RISC-V (RV64) Linux binaries.
 *
 * The register vocabulary is AArch64-shaped because the shared code generators
 * use it; `lib/riscv/encode.js` maps logical register 8 onto a7 so the syscall
 * number lands in the right place. The routine bodies live in
 * `../lang/runtime-shared.js`; this module supplies the RISC-V encoder and the
 * target-specific raw instructions. Raw Linux syscalls only (no libc):
 * write(2) is a7=64, exit(2) is a7=93. Every routine follows the standard
 * RISC-V calling convention (a0-a7 args/results, ra link).
 */

import * as enc from './encode.js';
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
    brRaw: (reg) => enc.br(reg),      // jalr zero, reg, 0
    breakRaw: () => enc.ebreak(),
    uefiRuntime: () => {
      throw new Error('RISC-V backend does not implement UEFI');
    },
  });
}
