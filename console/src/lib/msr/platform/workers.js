/**
 * Worker capability.
 *
 * The capability is the owned `Worker` implementation itself, defined in
 * `lib/runtime/worker.js`. This module is the narrow platform-facing binding:
 * it publishes that implementation as the `workers` capability and as the
 * `worker_threads` builtin, without asking the binary or an external thread API for
 * a different class. The runtime is only the entry point; the behavior lives
 * in the owned module.
 */

import {
  Worker, parentPort, threadsAvailable,
} from '../runtime/worker.js';

/** The owned worker API, suitable for `globalThis.capabilities.workers`. */
export const workerCapability = Object.freeze({
  Worker,
  parentPort,
  isMainThread: true,
  threadId: 0,
  threadsAvailable: threadsAvailable(),
});

export { Worker, parentPort, threadsAvailable };
