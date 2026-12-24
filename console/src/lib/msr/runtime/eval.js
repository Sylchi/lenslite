/**
 * Owned evaluation.
 *
 * This is not ambient `eval`. It compiles source through the same parser, ESM
 * linker, MIR lowering and back end as `msr build`, then runs the resulting
 * image through the owned ELF emulator. No ambient evaluator, external loader,
 * filesystem or lexical scope is involved.
 *
 * Evaluation is intentionally explicit: the caller supplies source bytes, the
 * in-memory module table, the WebIDL table that defines its global names, and
 * the owned service object those globals dispatch to. The returned module facts
 * and artifact are ordinary values, so callers can inspect them without side
 * effects.
 */

import { createBackend } from '../lang/build.js';
import { writerFor, TEXT_BASE } from '../lang/elf.js';
import { TARGETS } from '../target/index.js';
import { generate } from '../x86_64/mircodegen.js';
import { runElfImage } from '../emu/index.js';
import { SCRIPT_WEBIDL } from '../surface/script-webidl.js';

const DEFAULT_PATH = 'msr/eval.ms';
const backend = createBackend({
  target: 'x86_64',
  generate,
  writeElf64: writerFor(TARGETS.x86_64.elfMachine),
  textBase: TEXT_BASE,
  machine: TARGETS.x86_64.elfMachine,
  relocatable: true,
});

/**
 * Compile and run one owned Metalscript source module.
 *
 * @param {string} source
 * @param {{
 *   path?: string,
 *   target?: string,
 *   sources?: Map<string,string>,
 *   webidl?: Array<{path:string, text:string}>,
 *   services?: any,
 *   run?: boolean,
 *   runOptions?: any,
 * }} [options]
 */
export function evaluateSource(source, options = {}) {
  if (typeof source !== 'string' || !source.length) {
    throw new Error('owned eval needs source text');
  }
  const target = options.target || 'x86_64';
  if (target !== 'x86_64') {
    throw new Error(`owned eval has no ${target} runner; use x86_64`);
  }
  const path = options.path || DEFAULT_PATH;
  /** @type {Map<string,string>} */
  const sources = new Map(options.sources || []);
  sources.set(path, source);
  const webidl = options.webidl === undefined
    ? [SCRIPT_WEBIDL] : options.webidl;

  const built = backend.build([path], {
    sources,
    target,
    webidl,
    progress: false,
  });
  /** @type {any} */
  const result = {
    path,
    target,
    artifact: built.elf,
    run: null,
    stdout: '',
    stderr: '',
    status: 0,
  };
  if (options.run === false) return result;

  const runOptions = { ...(options.runOptions || {}) };
  if (options.services) runOptions.services = options.services;
  const run = runElfImage(built.elf, runOptions);
  if (run.error) throw run.error;
  result.run = run;
  result.stdout = run.stdout || '';
  result.stderr = run.stderr || '';
  result.status = run.status;
  return result;
}

export { evaluateSource as evalSource };
