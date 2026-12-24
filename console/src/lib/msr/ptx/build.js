/**
 * Source -> PTX through the shared MIR backend.
 *
 * Like the LLVM and wasm back ends this does not go through `createBackend`:
 * the output is portable PTX text, not a native image. Unresolved callees stay
 * `.extern .func` declarations for the consuming driver to provide.
 *
 * This module is portable and performs no I/O. Node callers use
 * `ptx/mirbuild.ms` for `buildToFile`; browsers go through `lib/browser.js`.
 */

import { loadProgram } from '../lang/program.js';
import { lowerProgram } from '../mir/lower.js';
import { verifyOrThrow } from '../mir/verify.js';
import { generatePTX } from './codegen.js';

export { loadProgram, generatePTX };

/**
 * @param {any} program
 * @param {{entryName?: string, progress?: boolean|Function, strict?: boolean}} [opts]
 * @returns {ReturnType<typeof generatePTX>}
 */
export function generate(program, opts = {}) {
  const report = typeof opts.progress === 'function' ? opts.progress
    : opts.progress ? (msg) => process.stderr.write(`  ${msg}\n`) : null;
  const t0 = Date.now();

  const module = lowerProgram(program, {
    name: program.name || 'module',
    target: {
      arch: 'nvptx', wordBits: 64, pointerBits: 64, endian: 'little',
    },
    strict: opts.strict,
  });
  verifyOrThrow(module);

  const gen = generatePTX(module, { entryName: opts.entryName });
  if (report) {
    report(`ptx codegen: ${module.functions.length} functions, ` +
      `${gen.ptx.length} bytes in ${Date.now() - t0} ms`);
  }
  return gen;
}

/**
 * @param {string[]} paths
 * @param {any} [opts]
 */
export function build(paths, opts = {}) {
  const program = loadProgram(paths, { ...opts, target: 'ptx' });
  const gen = generate(program, {
    entryName: opts.entryName,
    progress: opts.progress,
    strict: opts.permissive ? false : undefined,
  });
  return { program, gen, ptx: gen.ptx };
}
