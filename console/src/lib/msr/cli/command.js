/**
 * Shared subcommand dispatch for the CLI.
 *
 * Commands such as `aapt`, `apksigner`, `esp` and `adb` all expose the same
 * shape: `--help`, a subcommand name, then subcommand arguments. Keeping the
 * dispatch, unknown-command exit codes and error formatting here means a new
 * tool only supplies its usage text and handlers.
 */

import { flagEnabled } from './args.js';
import { reportCommandError, reportUsage } from '../errors.js';

/** @typedef {{write: (text: string) => void}} TextStream */

/**
 * @typedef {object} CommandGroup
 * @property {string} usage
 * @property {string} prefix Command name used in diagnostics, e.g. `msr adb`.
 * @property {Record<string, (flags: Record<string, string|boolean>, positional: string[]) => number|Promise<number>>} commands
 * @property {(error: unknown) => boolean} [handles] Return true to format the
 *   error as `prefix: message`; false rethrows it so unexpected failures keep
 *   their stack.
 * @property {string} [unknownLabel] Noun used in the unknown-command message.
 * @property {boolean} [delegateHelp] When a tool name is present, pass `--help`
 *   through so the tool prints its own usage instead of the group usage.
 * @property {TextStream} [stdout]
 * @property {TextStream} [stderr]
 */

/**
 * Run one subcommand.
 *
 * Unknown subcommands print `prefix: unknown <label> "name"` followed by the
 * usage block and return 1; a missing subcommand prints only the usage block
 * and returns 2, matching the rest of the CLI.
 *
 * @param {Record<string, string|boolean>} flags
 * @param {string[]} positional
 * @param {CommandGroup} group
 * @returns {Promise<number>}
 */
export async function runCommandGroup(flags, positional, group) {
  const {
    usage, prefix, commands, handles = () => false,
    unknownLabel = 'command', delegateHelp = false,
    stdout = process.stdout, stderr = process.stderr,
  } = group;

  const name = positional[0];
  if (flagEnabled(flags, 'help') && !(delegateHelp && name !== undefined)) {
    stdout.write(usage);
    return 0;
  }

  const handler = name === undefined ? undefined : commands[name];
  if (!handler) {
    if (name !== undefined) {
      stderr.write(`${prefix}: unknown ${unknownLabel} "${name}"\n`);
    }
    reportUsage(usage, stderr);
    return name === undefined ? 2 : 1;
  }

  try {
    return await handler(flags, positional.slice(1));
  } catch (error) {
    if (!handles(error)) throw error;
    reportCommandError(error, prefix, stderr);
    return 1;
  }
}
