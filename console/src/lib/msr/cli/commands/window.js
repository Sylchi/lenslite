/**
 * `msr window` — open a visible window and run the animated gradient demo.
 *
 * This is a runtime command, not a wrapper around a browser or a compositor
 * client: the Wayland wire implementation is compiled into `bin/msr`, the
 * pixel buffer is the owned `Surface`, and the frame loop is Metalscript.
 */

import { gradientDemo } from '../../surface/demo.js';

const USAGE = `usage: msr window [--size WxH] [--frames N] [--title TEXT] [--display PATH] [--no-vsync]

  --size WxH       window size (default 960x640)
  --frames N       stop after N frames; 0 runs until the window closes
  --title TEXT     toplevel title
  --display PATH   explicit Wayland socket (default: WAYLAND_DISPLAY)
  --no-vsync       present without waiting for the compositor frame callback
`;

function parseSize(text) {
  const match = /^(\d+)[xX](\d+)$/.exec(String(text));
  if (!match) throw new Error(`invalid --size "${text}" (expected WxH)`);
  return { width: Number(match[1]), height: Number(match[2]) };
}

/**
 * @param {Record<string, string|boolean>} flags
 * @param {string[]} positional
 * @returns {Promise<number>}
 */
export async function run(flags, positional) {
  if (flags.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const size = flags.size ? parseSize(flags.size) : { width: 960, height: 640 };
  const frames = flags.frames === undefined ? 0 : Number(flags.frames);
  if (!Number.isFinite(frames) || frames < 0) {
    process.stderr.write(`msr window: invalid --frames "${flags.frames}"\n`);
    return 2;
  }
  try {
    gradientDemo({
      ...size,
      frames,
      title: flags.title === undefined ? undefined : String(flags.title),
      display: flags.display === undefined ? null : String(flags.display),
      vsync: !flags['no-vsync'],
    });
    return 0;
  } catch (error) {
    process.stderr.write(`msr window: ${error && error.message ? error.message : error}\n`);
    return 1;
  }
}
