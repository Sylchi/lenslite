/**
 * Source -> AArch64 PE32+ EFI application through the shared MIR backend.
 *
 * AArch64 firmware already uses AAPCS64, so ImageHandle/SystemTable arrive in
 * x0/x1 and the shared entry stub saves them without an ABI shim.
 */

import { createMirGenerate } from '../mir/codegen.js';
import { Asm } from './encode.js';
import * as enc from './encode.js';
import { emitRuntime } from './runtime.js';
import { TARGETS } from '../target/index.js';

const target = TARGETS['aarch64-uefi'];

export const generate = createMirGenerate({
  targetName: 'aarch64',
  Asm,
  enc,
  emitRuntime,
  textBase: target.textBase,
  usesZmmFlag: false,
  usesRtInit: false,
  uefi: true,
  indirectCall(a, reg) {
    // BLR Xn (no encoder wrapper; the AST backend emits the raw form too).
    a.emit(0xd63f0000 | ((reg & 31) << 5));
  },
});
