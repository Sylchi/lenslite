/**
 * Identifier redaction for sysprobe reports.
 *
 * A probe is most useful when it is shareable. Raw serials, UUIDs, MAC
 * addresses and home paths are the parts that should not leave the machine by
 * default, so `createRedactor` either passes them through (`--raw`, the
 * default for local inspection) or replaces them with a stable fingerprint.
 */

const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK = 0xffffffffffffffffn;

/**
 * Stable 64-bit FNV-1a fingerprint. Not a security hash: it keeps identifiers
 * comparable across runs without printing the identifier itself.
 * @param {unknown} value
 * @returns {string}
 */
export function fingerprint(value) {
  const text = String(value ?? '');
  let hash = FNV_OFFSET;
  for (let i = 0; i < text.length; i++) {
    hash ^= BigInt(text.charCodeAt(i));
    hash = (hash * FNV_PRIME) & MASK;
  }
  return `fp:${hash.toString(16).padStart(16, '0')}`;
}

/**
 * Mask the device-specific half of a MAC address but keep the OUI, which is
 * what identifies the adapter vendor.
 * @param {string} value
 */
export function maskMac(value) {
  const parts = String(value || '').split(':');
  if (parts.length !== 6) return fingerprint(value);
  return `${parts[0]}:${parts[1]}:${parts[2]}:xx:xx:xx`;
}

/**
 * @param {{enabled?: boolean, home?: string, user?: string}} [opts]
 */
export function createRedactor(opts = {}) {
  const enabled = !!opts.enabled;
  const home = opts.home ? String(opts.home).replace(/\\/g, '/') : '';
  const user = opts.user ? String(opts.user) : '';

  /** @param {unknown} value */
  const id = (value) => {
    if (value === null || value === undefined || value === '') return null;
    return enabled ? fingerprint(value) : String(value);
  };

  /** @param {unknown} value */
  const mac = (value) => {
    if (!value) return null;
    return enabled ? maskMac(String(value)) : String(value);
  };

  /** @param {unknown} value */
  const path = (value) => {
    if (!value) return value;
    let text = String(value);
    if (!enabled) return text;
    if (home) {
      const native = text.replace(/\\/g, '/');
      if (native === home) return '~';
      if (native.startsWith(`${home}/`)) return `~${native.slice(home.length)}`;
    }
    if (user) text = text.split(user).join('<user>');
    return text;
  };

  /** Replace the current user name anywhere in free text. @param {unknown} value */
  const text = (value) => {
    if (!value || !enabled || !user) return value;
    return String(value).split(user).join('<user>');
  };

  return { enabled, id, mac, path, text };
}
