/**
 * Source -> WebAssembly module through the shared MIR backend.
 *
 * Unlike the native backends this does not go through `createBackend`: the
 * output is a wasm binary, not an ELF image, and there is no executable bit or
 * symbol map to write.
 *
 * This module is portable and performs no I/O. Node callers use
 * `wasm/mirbuild.ms` for `buildToFile`; browsers use `lib/browser.js`.
 */

import { loadProgram } from '../lang/program.js';
import { generate } from './codegen.js';

export { loadProgram, generate };

/**
 * @param {string[]} paths
 * @param {any} [opts]
 */
export function build(paths, opts = {}) {
  const program = loadProgram(paths, { ...opts, target: 'wasm32' });
  const gen = generate(program, {
    entryName: opts.entryName,
    progress: opts.progress,
    strict: opts.permissive ? false : undefined,
    wasi: opts.wasi ? true : undefined,
  });
  return { program, gen, wasm: gen.wasm };
}
