/**
 * MIR -> AArch64 backend glue.
 */

import { createMirGenerate } from '../mir/codegen.js';
import { Asm } from './encode.js';
import * as enc from './encode.js';
import { emitRuntime } from './runtime.js';
import { TEXT_BASE } from '../lang/elf.js';

export const generate = createMirGenerate({
  targetName: 'aarch64',
  Asm,
  enc,
  emitRuntime,
  textBase: TEXT_BASE,
  usesZmmFlag: false,
  usesRtInit: false,
  indirectCall(a, reg) {
    // BLR Xn. The AArch64 encoder has no wrapper because the AST backend also
    // emits the raw form for indirect calls.
    a.emit(0xd63f0000 | ((reg & 31) << 5));
  },
});
