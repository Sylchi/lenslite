/**
 * Source -> LLVM IR through the shared MIR backend.
 *
 * Like the wasm back end this does not go through `createBackend`: the output
 * is portable LLVM IR text, not an ELF image. There is no runtime buffer or
 * executable bit; unresolved callees stay `declare`s and the consuming linker
 * resolves them against the owned runtime.
 *
 * This module is portable and performs no I/O. Machine callers use
 * `llvm/mirbuild.ms` for `buildToFile`; browsers go through `lib/browser.js`.
 */

import { loadProgram } from '../lang/program.js';
import { lowerProgram } from '../mir/lower.js';
import { verifyOrThrow } from '../mir/verify.js';
import { MirCodegenError } from '../mir/codegen.js';
import { generateLLVM } from './codegen.js';

export { loadProgram, generateLLVM };

/**
 * @param {any} program
 * @param {{entryName?: string, progress?: boolean|Function, strict?: boolean}} [opts]
 * @returns {ReturnType<typeof generateLLVM>}
 */
export function generate(program, opts = {}) {
  const report = typeof opts.progress === 'function' ? opts.progress
    : opts.progress ? (msg) => process.stderr.write(`  ${msg}\n`) : null;
  const t0 = Date.now();

  const module = lowerProgram(program, {
    name: program.name || 'module',
    target: {
      arch: 'llvm64', wordBits: 64, pointerBits: 64, endian: 'little',
    },
    strict: opts.strict,
  });
  verifyOrThrow(module);

  const gen = generateLLVM(module, { entryName: opts.entryName });
  if (report) {
    report(`llvm codegen: ${module.functions.length} functions, ` +
      `${gen.llvm.length} bytes in ${Date.now() - t0} ms`);
  }
  return gen;
}

/**
 * @param {string[]} paths
 * @param {any} [opts]
 */
export function build(paths, opts = {}) {
  const program = loadProgram(paths, { ...opts, target: 'llvm' });
  const gen = generate(program, {
    entryName: opts.entryName,
    progress: opts.progress,
    strict: opts.permissive ? false : undefined,
  });
  return { program, gen, llvm: gen.llvm };
}
