/**
 * Source -> x86_64 PE32+ EFI application through the shared MIR backend.
 */

import { createMirGenerate } from '../mir/codegen.js';
import { Asm } from './encode.js';
import * as enc from './encode.js';
import { emitRuntime } from './runtime.js';
import { TARGETS } from '../target/index.js';

const target = TARGETS['x86_64-uefi'];

export const generate = createMirGenerate({
  targetName: 'x86_64',
  Asm,
  enc,
  emitRuntime,
  textBase: target.textBase,
  usesZmmFlag: false,
  usesRtInit: false,
  uefi: true,
  labelsAreBytes: true,
  // Firmware delivers ImageHandle in RCX (source 1) and SystemTable in RDX
  // (source 2); the shared entry stub expects them in the internal argument
  // registers 0/1.
  uefiNormalizeArgs(a) {
    a.emit(enc.movReg(0, 1));
    a.emit(enc.movReg(1, 2));
  },
  indirectCall(a, reg) {
    a.emit(enc.callReg(reg));
  },
});
