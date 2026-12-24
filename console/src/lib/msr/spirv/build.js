/**
 * Source -> SPIR-V through the shared MIR backend.
 *
 * Like the LLVM, PTX and wasm back ends this does not go through
 * `createBackend`: the output is a portable SPIR-V binary, not a native image.
 *
 * This module is portable and performs no I/O. Node callers use
 * `spirv/mirbuild.ms` for `buildToFile`; browsers go through `lib/browser.js`.
 */

import { loadProgram } from '../lang/program.js';
import { lowerProgram } from '../mir/lower.js';
import { verifyOrThrow } from '../mir/verify.js';
import { generateSPIRV } from './codegen.js';

export { loadProgram, generateSPIRV };

/**
 * @param {any} program
 * @param {{entryName?: string, progress?: boolean|Function, strict?: boolean}} [opts]
 * @returns {ReturnType<typeof generateSPIRV>}
 */
export function generate(program, opts = {}) {
  const report = typeof opts.progress === 'function' ? opts.progress
    : opts.progress ? (msg) => process.stderr.write(`  ${msg}\n`) : null;
  const t0 = Date.now();

  const module = lowerProgram(program, {
    name: program.name || 'module',
    target: {
      arch: 'spirv', wordBits: 64, pointerBits: 64, endian: 'little',
    },
    strict: opts.strict,
  });
  verifyOrThrow(module);

  const gen = generateSPIRV(module, { entryName: opts.entryName });
  if (report) {
    report(`spirv codegen: ${module.functions.length} functions, ` +
      `${gen.spv.length} bytes in ${Date.now() - t0} ms`);
  }
  return gen;
}

/**
 * @param {string[]} paths
 * @param {any} [opts]
 */
export function build(paths, opts = {}) {
  const program = loadProgram(paths, { ...opts, target: 'spirv' });
  const gen = generate(program, {
    entryName: opts.entryName,
    progress: opts.progress,
    strict: opts.permissive ? false : undefined,
  });
  return { program, gen, spv: gen.spv };
}
