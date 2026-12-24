/**
 * Browser globals shim.
 *
 * Import this before any compiler module whose top level allocates bytes. It
 * installs the owned
 * {@link ByteBuffer} as `Buffer` only when the environment has no `Buffer`; Node and
 * other runtimes are left untouched. There is no `process` shim: portable code
 * asks `lib/platform/env.js` for cwd, stdio and files instead of probing a
 * global.
 */

import { installByteGlobals } from './buffer.js';

installByteGlobals();

export { installByteGlobals };
