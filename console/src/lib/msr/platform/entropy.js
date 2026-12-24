/**
 * Host entropy capability.
 *
 * Entropy is a transfer from the machine, never owned code. An embedder
 * publishes a fill function on the capability namespace as
 * `capabilities.entropy(view)`; the runtime only checks that the capability is
 * present and lets it fill the supplied byte view (or return replacement
 * bytes of the same length). There is no fallback to `Math.random`, clocks,
 * fixed seeds or an ambient `crypto` global, and no claim is made that the
 * host bytes are secure or audited. Missing capabilities throw at the call
 * site.
 */

import { requireCapability } from './capabilities.js';

const MAX_CHUNK = 65536;

/** @returns {(view: Uint8Array) => Uint8Array|void} */
export function requireEntropy() {
  const source = requireCapability('entropy');
  if (typeof source !== 'function') {
    throw new Error('entropy capability missing: host must provide capabilities.entropy(view)');
  }
  return source;
}

/** @param {Uint8Array} view @returns {Uint8Array} */
export function fillWithEntropy(view) {
  if (!(view instanceof Uint8Array)) {
    throw new TypeError('fillWithEntropy: destination must be a Uint8Array');
  }
  const source = requireEntropy();
  for (let offset = 0; offset < view.length; offset += MAX_CHUNK) {
    const chunk = view.subarray(offset, Math.min(view.length, offset + MAX_CHUNK));
    const returned = source(chunk);
    if (returned !== undefined) {
      if (!(returned instanceof Uint8Array) || returned.length !== chunk.length) {
        throw new Error('entropy capability returned invalid bytes');
      }
      chunk.set(returned);
    }
  }
  return view;
}
