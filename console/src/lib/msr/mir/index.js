/**
 * Shared MIR middle end.
 *
 * Front ends produce the common AST in lib/lang; this package lowers that AST
 * to a typed, target-independent SSA-ish IR, verifies it, and (de)serializes
 * it. Back ends consume MIR and own all target details.
 */

export {
  T, ptr, array, struct, func, classType, defineStruct, defineStructLayout, layoutStruct,
  typeKey, sameType, typeWidth, typeAlign, typeName, pointee,
  isVoid, isInt, isFloat, isPtr, isAggregate, isValueType,
} from './types.js';

export {
  MIR_VERSION, MIR_FORMAT,
  createModule, createFunction, createBlock, Builder,
  instructionProduces, instructionType, instructionUses,
} from './ir.js';

export { MIRError, mirType, lowerProgram, Lowerer } from './lower.js';

export {
  MIRVerifyError, verifyModule, verifyOrThrow,
} from './verify.js';

export {
  serializeModule, deserializeModule, dumpModule, dumpFunction, dumpInstruction,
} from './serialize.js';
