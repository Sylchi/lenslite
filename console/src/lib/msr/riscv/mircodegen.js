/**
 * MIR -> RISC-V (RV64) backend glue.
 *
 * The shared MIR generator is AArch64-shaped; `lib/riscv/encode.js` supplies
 * the same vocabulary with RISC-V encodings.
 */

import { createMirGenerate } from '../mir/codegen.js';
import { Asm } from './encode.js';
import * as enc from './encode.js';
import { emitRuntime } from './runtime.js';
import { TEXT_BASE } from '../lang/elf.js';

export const generate = createMirGenerate({
  targetName: 'riscv64',
  Asm,
  enc,
  emitRuntime,
  textBase: TEXT_BASE,
  usesZmmFlag: false,
  usesRtInit: false,
  indirectCall(a, reg) {
    // jalr ra, reg, 0
    a.emit(enc.jalr(30, reg, 0));
  },
});
