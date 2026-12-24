/**
 * `msr eval` — compile and run Metalscript source with the owned compiler.
 *
 * The old dispatcher called ambient `eval`; this command compiles the source
 * into an in-memory module and executes that image with the owned ELF emulator
 * instead. Source output is explicit: nothing is printed implicitly.
 */

import { reportCommandError, reportUsage } from '../../errors.js';
import { evaluateSource } from '../../runtime/eval.js';

const USAGE = 'usage: msr eval <source>\n';

/**
 * @param {Record<string, string|boolean>} flags
 * @param {string[]} positional
 * @returns {Promise<number>}
 */
export async function run(_flags, positional) {
  const source = positional.join(' ');
  if (!source) {
    reportUsage(USAGE);
    return 2;
  }
  let result;
  try {
    result = evaluateSource(source);
  } catch (err) {
    reportCommandError(err, 'msr eval');
    return 1;
  }
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.stdout) {
    process.stdout.write(result.stdout.endsWith('\n')
      ? result.stdout : `${result.stdout}\n`);
  }
  return result.status;
}
