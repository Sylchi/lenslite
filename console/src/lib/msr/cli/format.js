/**
 * Human-readable formatting shared by the CLI and the measurement tools.
 */

/**
 * Format a byte count with binary units (`B`, `KiB`, ... `TiB`).
 *
 * @param {number} n
 * @returns {string}
 */
export function fmtBytes(n) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = n;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

/**
 * Format an integer with thousands separators.
 *
 * @param {number} n
 * @returns {string}
 */
export function fmtNum(n) {
  // Grouping is plain string arithmetic: `toLocaleString` depends on `Intl`,
  // which the checked-in runtime does not provide. Keep the integer path
  // exact and leave non-integers to their own decimal rendering.
  const text = String(Math.trunc(n));
  const negative = text.startsWith('-');
  const digits = negative ? text.slice(1) : text;
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return negative ? `-${grouped}` : grouped;
}

/**
 * Render a value as the CLI's pretty JSON output, including the trailing
 * newline every command writes. Keeping the indentation here means `--json`
 * output is byte-identical across tools.
 *
 * @param {unknown} value
 * @param {(this: unknown, key: string, value: unknown) => unknown} [replacer]
 * @returns {string}
 */
export function jsonText(value, replacer) {
  return `${JSON.stringify(value, replacer, 2)}\n`;
}
