/**
 * `msr fetch` — download a GitHub repository snapshot into memory and show
 * what it contains.
 *
 *   msr fetch <github-url> [--ref <ref>] [--path <subpath>] [--list] [--json]
 *
 * Nothing is written to disk: this is an inspection command for the same
 * in-memory snapshot that `compile <github-url>` and `build <github-url>`
 * consume implicitly.
 */

import { isGitHubUrl } from '../../remote/github.js';
import { flagEnabled } from '../args.js';
import { reportCommandError, reportUsage } from '../../errors.js';
import { resolveSourceInputs } from '../remote.js';
import { fmtBytes, fmtNum, jsonText } from '../format.js';

const USAGE =
  'usage: msr fetch <github-url> [--ref <ref>] [--path <subpath>] ' +
  '[--list] [--json]';

/**
 * @param {Record<string, string|boolean>} flags
 * @param {string[]} positional
 * @returns {Promise<number>}
 */
export async function run(flags, positional) {
  if (!positional.length) {
    reportUsage(USAGE);
    return 2;
  }
  const bad = positional.filter((input) => !isGitHubUrl(input));
  if (bad.length) {
    reportCommandError(new Error(`not a GitHub URL: ${bad.join(', ')}`), 'msr fetch');
    reportUsage(USAGE);
    return 2;
  }

  try {
    const { remotes } = await resolveSourceInputs(positional, flags);
    if (flagEnabled(flags, 'json')) {
      const payload = remotes.map((source) => ({
        url: source.url,
        owner: source.owner,
        repo: source.repo,
        ref: source.ref,
        subpath: source.subpath,
        virtualRoot: source.virtualRoot,
        files: source.filesCount,
        bytes: source.bytes,
        skipped: source.skipped,
        ...(flagEnabled(flags, 'list') ? { entries: [...source.files.keys()] } : {}),
      }));
      process.stdout.write(jsonText(payload));
      return 0;
    }

    for (const source of remotes) {
      const ref = source.ref ? `@${source.ref}` : '';
      console.log(`${source.owner}/${source.repo}${ref}`);
      console.log(`  files    ${fmtNum(source.filesCount)}`);
      console.log(`  bytes    ${fmtBytes(source.bytes)}`);
      if (source.skipped) console.log(`  skipped  ${fmtNum(source.skipped)}`);
      console.log(`  root     ${source.virtualRoot}${source.subpath ? `/${source.subpath}` : ''}`);
      if (flagEnabled(flags, 'list')) {
        for (const rel of [...source.files.keys()].sort()) {
          console.log(`  ${rel}`);
        }
      }
    }
    return 0;
  } catch (err) {
    reportCommandError(err, 'msr fetch');
    return 1;
  }
}
