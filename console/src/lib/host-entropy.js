/* Host entropy adapter.
 *
 * Entropy is not owned by this app. This module is the single place that binds
 * app random bytes to the host's Web Crypto CSPRNG (`crypto.getRandomValues`)
 * and publishes the same fill function as the msr `capabilities.entropy`
 * capability. It makes no claim that the host source is secure or audited: it
 * is an external browser/runtime dependency. If the host has no
 * `crypto.getRandomValues`, the capability is absent and callers fail closed;
 * nothing falls back to `Math.random`, clocks, fixed seeds or a JS PRNG.
 */

const MAX_CHUNK = 65536;

function hostCrypto(target) {
  const c = target && target.crypto;
  return c && typeof c.getRandomValues === "function" ? c : null;
}

/** @param {any} [target] @returns {boolean} */
export function hostEntropyAvailable(target = globalThis) {
  return hostCrypto(target) !== null;
}

/** @param {Uint8Array} view @param {any} [target] @returns {Uint8Array} */
export function hostFillRandom(view, target = globalThis) {
  if (!(view instanceof Uint8Array)) throw new TypeError("hostFillRandom: Uint8Array required");
  const c = hostCrypto(target);
  if (!c) throw new Error("host entropy unavailable: crypto.getRandomValues is missing");
  for (let offset = 0; offset < view.length; offset += MAX_CHUNK) {
    const chunk = view.subarray(offset, Math.min(view.length, offset + MAX_CHUNK));
    if (chunk.buffer instanceof SharedArrayBuffer) {
      const temp = new Uint8Array(chunk.length);
      c.getRandomValues(temp);
      chunk.set(temp);
    }
    else {
      c.getRandomValues(chunk);
    }
  }
  return view;
}

/** @param {number} length @param {any} [target] @returns {Uint8Array} */
export function hostRandomBytes(length, target = globalThis) {
  const n = Number(length);
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError("hostRandomBytes: invalid length");
  return hostFillRandom(new Uint8Array(n), target);
}

/**
 * Publish the host CSPRNG as msr's declared entropy capability.
 * Returns false (and removes any stale capability) when the host has none.
 * @param {any} [target]
 * @returns {boolean}
 */
export function installHostEntropy(target = globalThis) {
  if (!target || typeof target !== "object") return false;
  const c = hostCrypto(target);
  if (!c) {
    if (target.capabilities) delete target.capabilities.entropy;
    return false;
  }
  const caps = target.capabilities || (target.capabilities = Object.create(null));
  caps.entropy = (view) => hostFillRandom(view, target);
  return true;
}

installHostEntropy();
