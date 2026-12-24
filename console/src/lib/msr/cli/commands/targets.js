/**
 * `msr targets` — list the output targets the toolchain knows about.
 *
 * The registry is the single source of truth for `build`; this command only
 * renders it, so a new target shows up here automatically.
 */

import { flagEnabled } from '../args.js';
import { jsonText } from '../format.js';
import { listTargets } from '../../../lib/target/index.js';

/**
 * @param {Record<string, string|boolean>} flags
 * @param {string[]} _positional
 * @returns {Promise<number>}
 */
export async function run(flags, _positional) {
  const targets = listTargets();
  if (flagEnabled(flags, 'json')) {
    process.stdout.write(jsonText(targets));
    return 0;
  }

  console.log('msr targets');
  for (const t of targets) {
    const execution = t.emulator === 'owned' ? ' (owned emulator)' :
      t.runner ? ` via ${t.runner.command}` : '';
    const wasi = t.wasi ? ' +wasi' : '';
    console.log(`  ${t.id.padEnd(12)} ${t.arch}/${t.os}${wasi}  ` +
      `${t.object} ${t.addressBits}-bit address, ${t.wordBits}-bit words${execution}`);
  }
  return 0;
}
