/**
 * MIR -> x86_64 backend glue.
 */

import { createMirGenerate } from '../mir/codegen.js';
import { Asm } from './encode.js';
import * as enc from './encode.js';
import { emitRuntime } from './runtime.js';
import { TEXT_BASE } from '../lang/elf.js';

export const generate = createMirGenerate({
  targetName: 'x86_64',
  Asm,
  enc,
  emitRuntime,
  textBase: TEXT_BASE,
  usesZmmFlag: true,
  usesRtInit: true,
  labelsAreBytes: true,
  indirectCall(a, reg) {
    a.emit(enc.callReg(reg));
  },
});
