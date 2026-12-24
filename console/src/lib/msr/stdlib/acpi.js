/**
 * ACPI table signatures and the two structures every ACPI reader needs.
 *
 * The tables in {@link ACPI_TABLES} are the ones defined by the ACPI
 * Specification 6.6 (chapter 5, "ACPI Software Programming Model"). Platform
 * tables that live outside the ACPI spec (DMAR, IVRS, ...) are deliberately
 * not listed: their signatures belong with the owning specification.
 *
 * Byte layouts use a small `kind` vocabulary so a decoder can be written once:
 *
 * - `ascii` — fixed-width string, NUL-padded
 * - `u8`, `u32`, `u64` — little-endian unsigned integer
 * - `bytes` — opaque bytes
 *
 * `findRsdp()` and `readRsdp()` implement the RSDP discovery and checksum
 * rules from §5.2.5.1; `readDescriptionHeader()` decodes the common header
 * shared by every other table.
 */

/** The eight-byte RSDP signature, including its trailing space. */
export const RSDP_SIGNATURE = 'RSD PTR ';

/** ACPI tables defined by the specification, keyed by their four-byte signature. */
export const ACPI_TABLES = Object.freeze({
  APIC: Object.freeze({ name: 'Multiple APIC Description Table', section: '5.2.12' }),
  BERT: Object.freeze({ name: 'Boot Error Record Table', section: '18.3.1' }),
  BGRT: Object.freeze({ name: 'Boot Graphics Resource Table', section: '5.2.23' }),
  CCEL: Object.freeze({ name: 'Virtual Firmware Confidential Computing Event Log Table', section: null }),
  CPEP: Object.freeze({ name: 'Corrected Platform Error Polling Table', section: '5.2.18' }),
  DSDT: Object.freeze({ name: 'Differentiated System Description Table', section: '5.2.11.1' }),
  ECDT: Object.freeze({ name: 'Embedded Controller Boot Resources Table', section: '5.2.15' }),
  EINJ: Object.freeze({ name: 'Error Injection Table', section: '18.6.1' }),
  ERST: Object.freeze({ name: 'Error Record Serialization Table', section: '18.5' }),
  FACP: Object.freeze({ name: 'Fixed ACPI Description Table (FADT)', section: '5.2.9' }),
  FACS: Object.freeze({ name: 'Firmware ACPI Control Structure', section: '5.2.10' }),
  FPDT: Object.freeze({ name: 'Firmware Performance Data Table', section: '5.2.24' }),
  GTDT: Object.freeze({ name: 'Generic Timer Description Table', section: '5.2.25' }),
  HEST: Object.freeze({ name: 'Hardware Error Source Table', section: '18.3.2' }),
  MISC: Object.freeze({ name: 'Miscellaneous GUIDed Table Entries', section: '5.2.34' }),
  MPST: Object.freeze({ name: 'Memory Power State Table', section: '5.2.22' }),
  MSCT: Object.freeze({ name: 'Maximum System Characteristics Table', section: '5.2.19' }),
  NFIT: Object.freeze({ name: 'NVDIMM Firmware Interface Table', section: '5.2.26' }),
  NHLT: Object.freeze({ name: 'Non-HDAudio Link Table', section: '5.2.27' }),
  PCCT: Object.freeze({ name: 'Platform Communications Channel Table', section: '14.1' }),
  PHAT: Object.freeze({ name: 'Platform Health Assessment Table', section: '5.2.32' }),
  PMTT: Object.freeze({ name: 'Platform Memory Topology Table', section: '5.2.22.12' }),
  PPTT: Object.freeze({ name: 'Processor Properties Topology Table', section: '5.2.31' }),
  PSDT: Object.freeze({ name: 'Persistent System Description Table', section: '5.2.11.3' }),
  RAS2: Object.freeze({ name: 'ACPI RAS2 Feature Table', section: '5.2.21' }),
  RASF: Object.freeze({ name: 'ACPI RAS Feature Table', section: '5.2.20' }),
  RHCT: Object.freeze({ name: 'RISC-V Hart Capabilities Table', section: '5.2.37' }),
  RSDT: Object.freeze({ name: 'Root System Description Table', section: '5.2.7' }),
  SBST: Object.freeze({ name: 'Smart Battery Specification Table', section: '5.2.14' }),
  SDEV: Object.freeze({ name: 'Secure Devices Table', section: '5.2.28' }),
  SLIT: Object.freeze({ name: 'System Locality Distance Information Table', section: '5.2.17' }),
  SRAT: Object.freeze({ name: 'System Resource Affinity Table', section: '5.2.16' }),
  SSDT: Object.freeze({ name: 'Secondary System Description Table', section: '5.2.11.2' }),
  SVKL: Object.freeze({ name: 'Storage Volume Key Data Table', section: null }),
  XSDT: Object.freeze({ name: 'Extended System Description Table', section: '5.2.8' }),
});

/**
 * Root System Description Pointer (ACPI 6.6 §5.2.5.3, table 5.3).
 * Revision 0 ends at `RsdtAddress`; revision 2 adds the XSDT fields.
 */
export const RSDP = Object.freeze({
  signature: RSDP_SIGNATURE,
  size: 36,
  fields: Object.freeze([
    Object.freeze({ name: 'Signature', offset: 0, length: 8, kind: 'ascii' }),
    Object.freeze({ name: 'Checksum', offset: 8, length: 1, kind: 'u8' }),
    Object.freeze({ name: 'OemId', offset: 9, length: 6, kind: 'ascii', trim: true }),
    Object.freeze({ name: 'Revision', offset: 15, length: 1, kind: 'u8' }),
    Object.freeze({ name: 'RsdtAddress', offset: 16, length: 4, kind: 'u32' }),
    Object.freeze({ name: 'Length', offset: 20, length: 4, kind: 'u32' }),
    Object.freeze({ name: 'XsdtAddress', offset: 24, length: 8, kind: 'u64' }),
    Object.freeze({ name: 'ExtendedChecksum', offset: 32, length: 1, kind: 'u8' }),
    Object.freeze({ name: 'Reserved', offset: 33, length: 3, kind: 'bytes' }),
  ]),
});

/** Common DESCRIPTION_HEADER at the start of every ACPI table (§5.2.6, table 5.4). */
export const DESCRIPTION_HEADER = Object.freeze({
  size: 36,
  fields: Object.freeze([
    Object.freeze({ name: 'Signature', offset: 0, length: 4, kind: 'ascii' }),
    Object.freeze({ name: 'Length', offset: 4, length: 4, kind: 'u32' }),
    Object.freeze({ name: 'Revision', offset: 8, length: 1, kind: 'u8' }),
    Object.freeze({ name: 'Checksum', offset: 9, length: 1, kind: 'u8' }),
    Object.freeze({ name: 'OemId', offset: 10, length: 6, kind: 'ascii', trim: true }),
    Object.freeze({ name: 'OemTableId', offset: 16, length: 8, kind: 'ascii', trim: true }),
    Object.freeze({ name: 'OemRevision', offset: 24, length: 4, kind: 'u32' }),
    Object.freeze({ name: 'CreatorId', offset: 28, length: 4, kind: 'ascii', trim: true }),
    Object.freeze({ name: 'CreatorRevision', offset: 32, length: 4, kind: 'u32' }),
  ]),
});

/** @param {Uint8Array} bytes @param {number} offset @param {number} length */
function slice(bytes, offset, length) {
  if (offset < 0 || length < 0 || offset + length > bytes.length) {
    throw new RangeError(`ACPI field at ${offset}+${length} exceeds a ${bytes.length}-byte buffer`);
  }
  return bytes.subarray(offset, offset + length);
}

/** @param {Uint8Array} bytes @param {number} offset @param {number} length @param {boolean} [trim] */
function ascii(bytes, offset, length, trim = false) {
  let out = '';
  for (const byte of slice(bytes, offset, length)) {
    if (byte === 0) break;
    out += String.fromCharCode(byte);
  }
  return trim ? out.replace(/ +$/, '') : out;
}

/** @param {Uint8Array} bytes @param {number} offset @param {number} length */
function uint(bytes, offset, length) {
  let value = 0;
  for (let i = length - 1; i >= 0; i--) value = value * 256 + bytes[offset + i];
  return value;
}

/** @param {Uint8Array} bytes @param {number} offset @param {number} length */
function uint64(bytes, offset, length) {
  let value = 0n;
  for (let i = length - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[offset + i]);
  return value;
}

/** @param {Uint8Array} bytes @param {object} field */
function readField(bytes, field) {
  const { offset, length, kind } = field;
  if (kind === 'ascii') return ascii(bytes, offset, length, field.trim === true);
  if (kind === 'u8') return uint(bytes, offset, length);
  if (kind === 'u32') return uint(bytes, offset, length);
  if (kind === 'u64') return uint64(bytes, offset, length);
  return slice(bytes, offset, length);
}

/**
 * Sum of bytes modulo 256. A valid ACPI checksum covers a whole structure and
 * is zero (the checksum byte is part of the sum).
 * @param {Uint8Array} bytes
 * @param {number} [offset]
 * @param {number} [length]
 * @returns {number}
 */
export function checksum8(bytes, offset = 0, length = bytes.length - offset) {
  let sum = 0;
  for (const byte of slice(bytes, offset, length)) sum = (sum + byte) & 0xff;
  return sum;
}

/** @param {Uint8Array} bytes @param {number} [offset] @param {number} [length] */
export function hasValidChecksum(bytes, offset = 0, length = bytes.length - offset) {
  return checksum8(bytes, offset, length) === 0;
}

/**
 * Find the RSDP in a memory image. ACPI places it on a 16-byte boundary either
 * in the first kilobyte of the EBDA or in the 0xE0000-0xFFFFF BIOS area; the
 * scan is caller-directed so a firmware image can pass its own range.
 *
 * @param {Uint8Array} bytes
 * @param {{start?: number, end?: number, alignment?: number}} [options]
 * @returns {number} byte offset, or -1 when no RSDP signature is present
 */
export function findRsdp(bytes, options = {}) {
  const { start = 0, end = bytes.length, alignment = 16 } = options;
  const signature = [...RSDP_SIGNATURE].map((ch) => ch.charCodeAt(0));
  for (let offset = start; offset + signature.length <= end; offset += alignment) {
    let match = true;
    for (let i = 0; i < signature.length; i++) {
      if (bytes[offset + i] !== signature[i]) {
        match = false;
        break;
      }
    }
    if (match) return offset;
  }
  return -1;
}

/**
 * Decode an RSDP. Addresses are numbers for the 32-bit fields and `BigInt` for
 * the 64-bit XSDT address; revision 0 images stop after `RsdtAddress`.
 *
 * @param {Uint8Array} bytes
 * @param {number} [offset]
 * @returns {{signature: string, checksum: number, oemId: string, revision: number,
 *            rsdtAddress: number, length: number, xsdtAddress: bigint,
 *            extendedChecksum: number, valid: boolean}}
 */
export function readRsdp(bytes, offset = 0) {
  if (offset + 20 > bytes.length) {
    throw new RangeError(`RSDP at ${offset} needs at least 20 bytes, buffer has ${bytes.length - offset}`);
  }
  const view = bytes.subarray(offset);
  const signature = ascii(view, 0, 8);
  if (signature !== RSDP_SIGNATURE) {
    throw new Error(`RSDP signature is ${JSON.stringify(signature)}, expected ${JSON.stringify(RSDP_SIGNATURE)}`);
  }
  const revision = uint(view, 15, 1);
  if (revision !== 0 && view.length < RSDP.size) {
    throw new RangeError(`RSDP revision ${revision} needs ${RSDP.size} bytes, buffer has ${view.length}`);
  }
  const declaredLength = revision === 0 ? 20 : uint(view, 20, 4);
  const length = declaredLength < 20 ? 20 : declaredLength;
  if (length > view.length) {
    throw new RangeError(`RSDP declares ${length} bytes, buffer has ${view.length}`);
  }
  return {
    signature,
    checksum: uint(view, 8, 1),
    oemId: ascii(view, 9, 6, true),
    revision,
    rsdtAddress: uint(view, 16, 4),
    length,
    xsdtAddress: revision === 0 ? 0n : uint64(view, 24, 8),
    extendedChecksum: revision === 0 ? 0 : uint(view, 32, 1),
    valid: hasValidChecksum(view, 0, length),
  };
}

/**
 * Decode the common DESCRIPTION_HEADER of any ACPI table.
 * @param {Uint8Array} bytes
 * @param {number} [offset]
 * @returns {{signature: string, length: number, revision: number, checksum: number,
 *            oemId: string, oemTableId: string, oemRevision: number,
 *            creatorId: string, creatorRevision: number, valid: boolean}}
 */
export function readDescriptionHeader(bytes, offset = 0) {
  if (offset + DESCRIPTION_HEADER.size > bytes.length) {
    throw new RangeError(`ACPI header at ${offset} needs ${DESCRIPTION_HEADER.size} bytes, buffer has ${bytes.length - offset}`);
  }
  const view = bytes.subarray(offset);
  const values = {};
  for (const field of DESCRIPTION_HEADER.fields) {
    const key = field.name.charAt(0).toLowerCase() + field.name.slice(1);
    values[key] = readField(view, field);
  }
  const length = values.length;
  values.valid = length >= DESCRIPTION_HEADER.size && offset + length <= bytes.length &&
    hasValidChecksum(view, 0, length);
  return /** @type {any} */ (values);
}

export default ACPI_TABLES;
