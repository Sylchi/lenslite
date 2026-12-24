/**
 * UEFI protocol definitions for the portable standard library.
 *
 * The UEFI model is small: a protocol is a GUID, an interface structure and a
 * set of services (UEFI 2.11 §2.4, §7.3). This module makes that model data:
 *
 *   - `UEFI_GUIDS` (in `uefi-guid-catalog.js`) names every GUID in the spec.
 *   - `PROTOCOL_INTERFACES` describes the services of the protocols whose
 *     prototypes have been transcribed from the specification.
 *   - `protocols` merges the two into one queryable registry.
 *
 * A protocol that is named but not yet described is still representable; asking
 * for its interface with `requireInterface()` throws instead of pretending the
 * services exist. Adding a protocol is data, never an `if` branch.
 *
 * This module is pure data plus lookup helpers: no `node:*`, no `Buffer`, no
 * `Math`, no allocation-dependent behaviour beyond plain objects and maps.
 */

import { guidToBytes, guidToString } from './uefi.js';
import { UEFI_GUIDS, UEFI_PROTOCOL_GUIDS } from './uefi-guid-catalog.js';

/** EFI_STATUS values (UEFI 2.11 §2.3.4, Appendix D). */
export const STATUS = Object.freeze({
  EFI_SUCCESS: 0x0n,
  EFI_LOAD_ERROR: 0x8000000000000001n,
  EFI_INVALID_PARAMETER: 0x8000000000000002n,
  EFI_UNSUPPORTED: 0x8000000000000003n,
  EFI_BAD_BUFFER_SIZE: 0x8000000000000004n,
  EFI_BUFFER_TOO_SMALL: 0x8000000000000005n,
  EFI_NOT_READY: 0x8000000000000006n,
  EFI_DEVICE_ERROR: 0x8000000000000007n,
  EFI_WRITE_PROTECTED: 0x8000000000000008n,
  EFI_OUT_OF_RESOURCES: 0x8000000000000009n,
  EFI_VOLUME_CORRUPTED: 0x800000000000000an,
  EFI_VOLUME_FULL: 0x800000000000000bn,
  EFI_NO_MEDIA: 0x800000000000000cn,
  EFI_MEDIA_CHANGED: 0x800000000000000dn,
  EFI_NOT_FOUND: 0x800000000000000en,
  EFI_ACCESS_DENIED: 0x800000000000000fn,
  EFI_NO_RESPONSE: 0x8000000000000010n,
  EFI_NO_MAPPING: 0x8000000000000011n,
  EFI_TIMEOUT: 0x8000000000000012n,
  EFI_NOT_STARTED: 0x8000000000000013n,
  EFI_ALREADY_STARTED: 0x8000000000000014n,
  EFI_ABORTED: 0x8000000000000015n,
  EFI_ICMP_ERROR: 0x8000000000000016n,
  EFI_TFTP_ERROR: 0x8000000000000017n,
  EFI_PROTOCOL_ERROR: 0x8000000000000018n,
  EFI_INCOMPATIBLE_VERSION: 0x8000000000000019n,
  EFI_SECURITY_VIOLATION: 0x800000000000001an,
  EFI_CRC_ERROR: 0x800000000000001bn,
  EFI_END_OF_MEDIA: 0x800000000000001cn,
  EFI_END_OF_FILE: 0x800000000000001fn,
  EFI_INVALID_LANGUAGE: 0x8000000000000020n,
  EFI_COMPROMISED_DATA: 0x8000000000000021n,
  EFI_HTTP_ERROR: 0x8000000000000023n,

  EFI_WARN_UNKNOWN_GLYPH: 0x1n,
  EFI_WARN_DELETE_FAILURE: 0x2n,
  EFI_WARN_WRITE_FAILURE: 0x3n,
  EFI_WARN_BUFFER_TOO_SMALL: 0x4n,
  EFI_WARN_STALE_DATA: 0x5n,
  EFI_WARN_FILE_SYSTEM: 0x6n,
  EFI_WARN_RESET_REQUIRED: 0x7n,
});

const STATUS_BY_VALUE = new Map(
  Object.entries(STATUS).map(([name, value]) => [value.toString(), name]),
);

/** EFI_OPEN_PROTOCOL_* attributes (UEFI 2.11 §7.3.9). */
export const OPEN_PROTOCOL = Object.freeze({
  BY_HANDLE_PROTOCOL: 0x00000001,
  GET_PROTOCOL: 0x00000002,
  TEST_PROTOCOL: 0x00000004,
  BY_CHILD_CONTROLLER: 0x00000008,
  BY_DRIVER: 0x00000010,
  EXCLUSIVE: 0x00000020,
});

/** EFI_LOCATE_SEARCH_TYPE (UEFI 2.11 §7.3.14). */
export const LOCATE_SEARCH = Object.freeze({
  ALL_HANDLES: 0,
  BY_REGISTER_NOTIFY: 1,
  BY_PROTOCOL: 2,
});

/** @param {bigint|number} value @returns {bigint} */
export function asStatus(value) {
  if (typeof value === 'bigint') return BigInt.asUintN(64, value);
  if (typeof value === 'number') return BigInt.asUintN(64, BigInt(value));
  throw new TypeError(`EFI_STATUS must be a bigint or integer number, got ${typeof value}`);
}

/** True when the high bit is set (`EFI_ERROR`). */
export function isError(value) {
  return BigInt.asIntN(64, asStatus(value)) < 0n;
}

/** True for a non-zero status whose high bit is clear (`EFI_WARN`). */
export function isWarning(value) {
  const status = asStatus(value);
  return status !== 0n && !isError(status);
}

/** Human-readable name for a status value, or `EFI_STATUS(0x...)`. */
export function statusName(value) {
  const status = asStatus(value);
  return STATUS_BY_VALUE.get(status.toString()) || `EFI_STATUS(0x${status.toString(16)})`;
}

/**
 * Canonical lower-case spelling of a GUID. Accepts a textual GUID or 16 bytes.
 * Throws on malformed input (the GUID helpers already fail loudly).
 * @param {string|Uint8Array} guid
 * @returns {string}
 */
export function canonicalGuid(guid) {
  if (typeof guid === 'string') return guidToString(guidToBytes(guid));
  if (guid instanceof Uint8Array) return guidToString(guid);
  throw new TypeError('GUID must be a string or Uint8Array');
}

/** One service of a protocol interface. */
const fn = (name, args = [], returns = 'EFI_STATUS') => Object.freeze({
  name,
  args: Object.freeze(args.map((arg) => Object.freeze({
    name: arg[0],
    type: arg[1],
    dir: arg[2] || 'in',
  }))),
  returns,
});

/** One data field of a protocol interface. */
const field = (name, type) => Object.freeze({ name, type });

/**
 * Describe a protocol interface. `methods` is `null` when the protocol is
 * named in the GUID catalog but its services have not been transcribed yet.
 * @param {string} name
 * @param {object} [options]
 */
function iface(name, options = {}) {
  const guid = options.guid === undefined ? UEFI_GUIDS[name] : options.guid;
  if (guid === undefined) throw new Error(`iface: no GUID for ${name}`);
  return Object.freeze({
    name,
    // `null` is meaningful: EFI_FILE_PROTOCOL is returned by OpenVolume() and
    // has no installable GUID of its own.
    guid: guid === null ? null : canonicalGuid(guid),
    spec: options.spec || null,
    fields: options.fields ? Object.freeze(options.fields) : null,
    methods: options.methods ? Object.freeze(options.methods) : null,
  });
}

/**
 * The standard EFI_SERVICE_BINDING_PROTOCOL interface. Every `*_SERVICE_BINDING`
 * GUID in the network stack exposes exactly these two services (§11.2).
 * @param {string} name
 * @param {string} spec
 */
function serviceBinding(name, spec) {
  return iface(name, {
    spec,
    methods: [
      fn('CreateChild', [
        ['This', 'EFI_SERVICE_BINDING_PROTOCOL*'],
        ['ChildHandle', 'EFI_HANDLE*', 'out'],
      ]),
      fn('DestroyChild', [
        ['This', 'EFI_SERVICE_BINDING_PROTOCOL*'],
        ['ChildHandle', 'EFI_HANDLE'],
      ]),
    ],
  });
}

/**
 * Transcribed protocol interfaces.
 *
 * Service names and order come from each protocol's interface-structure
 * listing; argument lists come from the `(EFIAPI *...)` prototypes in the
 * official UEFI 2.11 text. A `null` method list is deliberate: it records that
 * the protocol's GUID is known but its services are not defined here.
 */
export const PROTOCOL_INTERFACES = Object.freeze({
  // ---------------------------------------------------------------- EFI core
  EFI_LOADED_IMAGE_PROTOCOL: iface('EFI_LOADED_IMAGE_PROTOCOL', {
    spec: 'UEFI 2.11 §9.2',
    fields: [
      field('Revision', 'UINT32'),
      field('ParentHandle', 'EFI_HANDLE'),
      field('SystemTable', 'EFI_SYSTEM_TABLE*'),
      field('DeviceHandle', 'EFI_HANDLE'),
      field('FilePath', 'EFI_DEVICE_PATH_PROTOCOL*'),
      field('Reserved', 'VOID*'),
      field('LoadOptionsSize', 'UINT32'),
      field('LoadOptions', 'VOID*'),
      field('ImageBase', 'VOID*'),
      field('ImageSize', 'UINT64'),
      field('ImageCodeType', 'EFI_MEMORY_TYPE'),
      field('ImageDataType', 'EFI_MEMORY_TYPE'),
    ],
    methods: [fn('Unload', [['This', 'EFI_LOADED_IMAGE_PROTOCOL*']])],
  }),

  EFI_DEVICE_PATH_PROTOCOL: iface('EFI_DEVICE_PATH_PROTOCOL', {
    spec: 'UEFI 2.11 §10.2',
    fields: [
      field('Type', 'UINT8'),
      field('SubType', 'UINT8'),
      field('Length', 'UINT8[2]'),
    ],
    methods: [],
  }),

  EFI_DRIVER_BINDING_PROTOCOL: iface('EFI_DRIVER_BINDING_PROTOCOL', {
    spec: 'UEFI 2.11 §11.1',
    fields: [
      field('ImageHandle', 'EFI_HANDLE'),
      field('DriverBindingHandle', 'EFI_HANDLE'),
    ],
    methods: [
      fn('Supported', [
        ['This', 'EFI_DRIVER_BINDING_PROTOCOL*'],
        ['ControllerHandle', 'EFI_HANDLE'],
        ['RemainingDevicePath', 'EFI_DEVICE_PATH_PROTOCOL*'],
      ]),
      fn('Start', [
        ['This', 'EFI_DRIVER_BINDING_PROTOCOL*'],
        ['ControllerHandle', 'EFI_HANDLE'],
        ['RemainingDevicePath', 'EFI_DEVICE_PATH_PROTOCOL*'],
      ]),
      fn('Stop', [
        ['This', 'EFI_DRIVER_BINDING_PROTOCOL*'],
        ['ControllerHandle', 'EFI_HANDLE'],
        ['NumberOfChildren', 'UINTN'],
        ['ChildHandleBuffer', 'EFI_HANDLE*'],
      ]),
    ],
  }),

  EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL: iface('EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL', {
    spec: 'UEFI 2.11 §12.4',
    fields: [field('Mode', 'EFI_SIMPLE_TEXT_OUTPUT_MODE*')],
    methods: [
      fn('Reset', [['This', 'EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL*'], ['ExtendedVerification', 'BOOLEAN']]),
      fn('OutputString', [['This', 'EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL*'], ['String', 'CHAR16*']]),
      fn('TestString', [['This', 'EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL*'], ['String', 'CHAR16*']]),
      fn('QueryMode', [
        ['This', 'EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL*'],
        ['ModeNumber', 'UINTN'],
        ['Columns', 'UINTN*', 'out'],
        ['Rows', 'UINTN*', 'out'],
      ]),
      fn('SetMode', [['This', 'EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL*'], ['ModeNumber', 'UINTN']]),
      fn('SetAttribute', [['This', 'EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL*'], ['Attribute', 'UINTN']]),
      fn('ClearScreen', [['This', 'EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL*']]),
      fn('SetCursorPosition', [
        ['This', 'EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL*'],
        ['Column', 'UINTN'],
        ['Row', 'UINTN'],
      ]),
      fn('EnableCursor', [['This', 'EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL*'], ['Visible', 'BOOLEAN']]),
    ],
  }),

  EFI_SIMPLE_TEXT_INPUT_PROTOCOL: iface('EFI_SIMPLE_TEXT_INPUT_PROTOCOL', {
    spec: 'UEFI 2.11 §12.3',
    fields: [field('WaitForKey', 'EFI_EVENT')],
    methods: [
      fn('Reset', [['This', 'EFI_SIMPLE_TEXT_INPUT_PROTOCOL*'], ['ExtendedVerification', 'BOOLEAN']]),
      fn('ReadKeyStroke', [
        ['This', 'EFI_SIMPLE_TEXT_INPUT_PROTOCOL*'],
        ['Key', 'EFI_INPUT_KEY*', 'out'],
      ]),
    ],
  }),

  EFI_SERIAL_IO_PROTOCOL: iface('EFI_SERIAL_IO_PROTOCOL', {
    spec: 'UEFI 2.11 §12.7',
    fields: [field('Mode', 'EFI_SERIAL_IO_MODE*')],
    methods: [
      fn('Reset', [['This', 'EFI_SERIAL_IO_PROTOCOL*']]),
      fn('SetAttributes', [
        ['This', 'EFI_SERIAL_IO_PROTOCOL*'],
        ['BaudRate', 'UINT64'],
        ['ReceiveFifoDepth', 'UINT32'],
        ['Timeout', 'UINT32'],
        ['Parity', 'EFI_PARITY_TYPE'],
        ['DataBits', 'UINT8'],
        ['StopBits', 'EFI_STOP_BITS_TYPE'],
      ]),
      fn('SetControlBits', [['This', 'EFI_SERIAL_IO_PROTOCOL*'], ['Control', 'UINT32']]),
      fn('GetControlBits', [['This', 'EFI_SERIAL_IO_PROTOCOL*'], ['Control', 'UINT32*', 'out']]),
      fn('Write', [
        ['This', 'EFI_SERIAL_IO_PROTOCOL*'],
        ['BufferSize', 'UINTN*', 'inout'],
        ['Buffer', 'VOID*'],
      ]),
      fn('Read', [
        ['This', 'EFI_SERIAL_IO_PROTOCOL*'],
        ['BufferSize', 'UINTN*', 'inout'],
        ['Buffer', 'VOID*', 'out'],
      ]),
    ],
  }),

  EFI_GRAPHICS_OUTPUT_PROTOCOL: iface('EFI_GRAPHICS_OUTPUT_PROTOCOL', {
    spec: 'UEFI 2.11 §14.1',
    fields: [field('Mode', 'EFI_GRAPHICS_OUTPUT_PROTOCOL_MODE*')],
    methods: [
      fn('QueryMode', [
        ['This', 'EFI_GRAPHICS_OUTPUT_PROTOCOL*'],
        ['ModeNumber', 'UINT32'],
        ['SizeOfInfo', 'UINTN*', 'out'],
        ['Info', 'EFI_GRAPHICS_OUTPUT_MODE_INFORMATION**', 'out'],
      ]),
      fn('SetMode', [
        ['This', 'EFI_GRAPHICS_OUTPUT_PROTOCOL*'],
        ['ModeNumber', 'UINT32'],
      ]),
      fn('Blt', [
        ['This', 'EFI_GRAPHICS_OUTPUT_PROTOCOL*'],
        ['BltBuffer', 'EFI_GRAPHICS_OUTPUT_BLT_PIXEL*'],
        ['BltOperation', 'EFI_GRAPHICS_OUTPUT_BLT_OPERATION'],
        ['SourceX', 'UINTN'],
        ['SourceY', 'UINTN'],
        ['DestinationX', 'UINTN'],
        ['DestinationY', 'UINTN'],
        ['Width', 'UINTN'],
        ['Height', 'UINTN'],
        ['Delta', 'UINTN'],
      ]),
    ],
  }),

  EFI_BLOCK_IO_PROTOCOL: iface('EFI_BLOCK_IO_PROTOCOL', {
    spec: 'UEFI 2.11 §13.9',
    fields: [
      field('Revision', 'UINT64'),
      field('Media', 'EFI_BLOCK_IO_MEDIA*'),
    ],
    methods: [
      fn('Reset', [['This', 'EFI_BLOCK_IO_PROTOCOL*'], ['ExtendedVerification', 'BOOLEAN']]),
      fn('ReadBlocks', [
        ['This', 'EFI_BLOCK_IO_PROTOCOL*'],
        ['MediaId', 'UINT32'],
        ['Lba', 'EFI_LBA'],
        ['BufferSize', 'UINTN'],
        ['Buffer', 'VOID*', 'out'],
      ]),
      fn('WriteBlocks', [
        ['This', 'EFI_BLOCK_IO_PROTOCOL*'],
        ['MediaId', 'UINT32'],
        ['Lba', 'EFI_LBA'],
        ['BufferSize', 'UINTN'],
        ['Buffer', 'VOID*'],
      ]),
      fn('FlushBlocks', [['This', 'EFI_BLOCK_IO_PROTOCOL*']]),
    ],
  }),

  EFI_SIMPLE_FILE_SYSTEM_PROTOCOL: iface('EFI_SIMPLE_FILE_SYSTEM_PROTOCOL', {
    spec: 'UEFI 2.11 §13.4',
    fields: [field('Revision', 'UINT64')],
    methods: [
      fn('OpenVolume', [
        ['This', 'EFI_SIMPLE_FILE_SYSTEM_PROTOCOL*'],
        ['Root', 'EFI_FILE_PROTOCOL**', 'out'],
      ]),
    ],
  }),

  EFI_FILE_PROTOCOL: iface('EFI_FILE_PROTOCOL', {
    spec: 'UEFI 2.11 §13.5',
    guid: null,
    fields: [field('Revision', 'UINT64')],
    methods: [
      fn('Open', [
        ['This', 'EFI_FILE_PROTOCOL*'],
        ['NewHandle', 'EFI_FILE_PROTOCOL**', 'out'],
        ['FileName', 'CHAR16*'],
        ['OpenMode', 'UINT64'],
        ['Attributes', 'UINT64'],
      ]),
      fn('Close', [['This', 'EFI_FILE_PROTOCOL*']]),
      fn('Delete', [['This', 'EFI_FILE_PROTOCOL*']]),
      fn('Read', [
        ['This', 'EFI_FILE_PROTOCOL*'],
        ['BufferSize', 'UINTN*', 'inout'],
        ['Buffer', 'VOID*', 'out'],
      ]),
      fn('Write', [
        ['This', 'EFI_FILE_PROTOCOL*'],
        ['BufferSize', 'UINTN*', 'inout'],
        ['Buffer', 'VOID*'],
      ]),
      fn('GetPosition', [['This', 'EFI_FILE_PROTOCOL*'], ['Position', 'UINT64*', 'out']]),
      fn('SetPosition', [['This', 'EFI_FILE_PROTOCOL*'], ['Position', 'UINT64']]),
      fn('GetInfo', [
        ['This', 'EFI_FILE_PROTOCOL*'],
        ['InformationType', 'EFI_GUID*'],
        ['BufferSize', 'UINTN*', 'inout'],
        ['Buffer', 'VOID*', 'out'],
      ]),
      fn('SetInfo', [
        ['This', 'EFI_FILE_PROTOCOL*'],
        ['InformationType', 'EFI_GUID*'],
        ['BufferSize', 'UINTN'],
        ['Buffer', 'VOID*'],
      ]),
      fn('Flush', [['This', 'EFI_FILE_PROTOCOL*']]),
      fn('OpenEx', [
        ['This', 'EFI_FILE_PROTOCOL*'],
        ['NewHandle', 'EFI_FILE_PROTOCOL**', 'out'],
        ['FileName', 'CHAR16*'],
        ['OpenMode', 'UINT64'],
        ['Attributes', 'UINT64'],
        ['Token', 'EFI_FILE_IO_TOKEN*'],
      ]),
      fn('ReadEx', [
        ['This', 'EFI_FILE_PROTOCOL*'],
        ['Token', 'EFI_FILE_IO_TOKEN*'],
      ]),
      fn('WriteEx', [
        ['This', 'EFI_FILE_PROTOCOL*'],
        ['Token', 'EFI_FILE_IO_TOKEN*'],
      ]),
      fn('FlushEx', [
        ['This', 'EFI_FILE_PROTOCOL*'],
        ['Token', 'EFI_FILE_IO_TOKEN*'],
      ]),
    ],
  }),

  EFI_PCI_IO_PROTOCOL: iface('EFI_PCI_IO_PROTOCOL', {
    spec: 'UEFI 2.11 §14.4',
    methods: [
      fn('PollMem', [
        ['This', 'EFI_PCI_IO_PROTOCOL*'],
        ['Width', 'EFI_PCI_IO_PROTOCOL_WIDTH'],
        ['BarIndex', 'UINT8'],
        ['Offset', 'UINT64'],
        ['Mask', 'UINT64'],
        ['Value', 'UINT64'],
        ['Delay', 'UINT64'],
        ['Result', 'UINT64*', 'out'],
      ]),
      fn('Mem.Read', [
        ['This', 'EFI_PCI_IO_PROTOCOL*'],
        ['Width', 'EFI_PCI_IO_PROTOCOL_WIDTH'],
        ['BarIndex', 'UINT8'],
        ['Offset', 'UINT64'],
        ['Count', 'UINTN'],
        ['Buffer', 'VOID*', 'out'],
      ]),
      fn('Mem.Write', [
        ['This', 'EFI_PCI_IO_PROTOCOL*'],
        ['Width', 'EFI_PCI_IO_PROTOCOL_WIDTH'],
        ['BarIndex', 'UINT8'],
        ['Offset', 'UINT64'],
        ['Count', 'UINTN'],
        ['Buffer', 'VOID*'],
      ]),
      fn('Io.Read', [
        ['This', 'EFI_PCI_IO_PROTOCOL*'],
        ['Width', 'EFI_PCI_IO_PROTOCOL_WIDTH'],
        ['BarIndex', 'UINT8'],
        ['Offset', 'UINT64'],
        ['Count', 'UINTN'],
        ['Buffer', 'VOID*', 'out'],
      ]),
      fn('Io.Write', [
        ['This', 'EFI_PCI_IO_PROTOCOL*'],
        ['Width', 'EFI_PCI_IO_PROTOCOL_WIDTH'],
        ['BarIndex', 'UINT8'],
        ['Offset', 'UINT64'],
        ['Count', 'UINTN'],
        ['Buffer', 'VOID*'],
      ]),
    ],
  }),

  // -------------------------------------------------------------- networking
  EFI_SIMPLE_NETWORK_PROTOCOL: iface('EFI_SIMPLE_NETWORK_PROTOCOL', {
    spec: 'UEFI 2.11 §23.2',
    fields: [
      field('Revision', 'UINT64'),
      field('Mode', 'EFI_SIMPLE_NETWORK_MODE*'),
    ],
    methods: [
      fn('Start', [['This', 'EFI_SIMPLE_NETWORK_PROTOCOL*']]),
      fn('Stop', [['This', 'EFI_SIMPLE_NETWORK_PROTOCOL*']]),
      fn('Initialize', [
        ['This', 'EFI_SIMPLE_NETWORK_PROTOCOL*'],
        ['ExtraRxBufferSize', 'UINTN'],
        ['ExtraTxBufferSize', 'UINTN'],
      ]),
      fn('Reset', [['This', 'EFI_SIMPLE_NETWORK_PROTOCOL*'], ['ExtendedVerification', 'BOOLEAN']]),
      fn('Shutdown', [['This', 'EFI_SIMPLE_NETWORK_PROTOCOL*']]),
      fn('ReceiveFilters', [
        ['This', 'EFI_SIMPLE_NETWORK_PROTOCOL*'],
        ['Enable', 'UINT32'],
        ['Disable', 'UINT32'],
        ['ResetMCastFilter', 'BOOLEAN'],
        ['MCastFilterCount', 'UINTN'],
        ['MCastFilter', 'EFI_MAC_ADDRESS*'],
      ]),
      fn('StationAddress', [
        ['This', 'EFI_SIMPLE_NETWORK_PROTOCOL*'],
        ['Reset', 'BOOLEAN'],
        ['New', 'EFI_MAC_ADDRESS*', 'inout'],
      ]),
      fn('Statistics', [
        ['This', 'EFI_SIMPLE_NETWORK_PROTOCOL*'],
        ['Reset', 'BOOLEAN'],
        ['StatisticsSize', 'UINTN*', 'inout'],
        ['StatisticsTable', 'EFI_NETWORK_STATISTICS*', 'out'],
      ]),
      fn('MCastIpToMac', [
        ['This', 'EFI_SIMPLE_NETWORK_PROTOCOL*'],
        ['IPv6', 'BOOLEAN'],
        ['IP', 'EFI_IP_ADDRESS*'],
        ['MAC', 'EFI_MAC_ADDRESS*', 'out'],
      ]),
      fn('NvData', [
        ['This', 'EFI_SIMPLE_NETWORK_PROTOCOL*'],
        ['ReadWrite', 'BOOLEAN'],
        ['Offset', 'UINTN'],
        ['BufferSize', 'UINTN'],
        ['Buffer', 'VOID*', 'inout'],
      ]),
      fn('GetStatus', [
        ['This', 'EFI_SIMPLE_NETWORK_PROTOCOL*'],
        ['InterruptStatus', 'UINT32*', 'out'],
        ['TxBuf', 'VOID**', 'out'],
      ]),
      fn('Transmit', [
        ['This', 'EFI_SIMPLE_NETWORK_PROTOCOL*'],
        ['HeaderSize', 'UINTN'],
        ['BufferSize', 'UINTN'],
        ['Buffer', 'VOID*'],
        ['SourceAddress', 'EFI_MAC_ADDRESS*'],
        ['DestinationAddress', 'EFI_MAC_ADDRESS*'],
        ['Protocol', 'UINT16*'],
      ]),
      fn('Receive', [
        ['This', 'EFI_SIMPLE_NETWORK_PROTOCOL*'],
        ['HeaderSize', 'UINTN*', 'inout'],
        ['BufferSize', 'UINTN*', 'inout'],
        ['Buffer', 'VOID*', 'out'],
        ['SourceAddress', 'EFI_MAC_ADDRESS*', 'out'],
        ['DestinationAddress', 'EFI_MAC_ADDRESS*', 'out'],
        ['Protocol', 'UINT16*', 'out'],
      ]),
    ],
  }),

  // -------------------------------------------------------- tcp/ip stack
  EFI_ARP_PROTOCOL: iface('EFI_ARP_PROTOCOL', {
    spec: 'UEFI 2.11 §29.1',
    methods: [
      fn('Configure', [
        ['This', 'EFI_ARP_PROTOCOL*'],
        ['ConfigData', 'EFI_ARP_CONFIG_DATA*'],
      ]),
      fn('Add', [
        ['This', 'EFI_ARP_PROTOCOL*'],
        ['DenyFlag', 'BOOLEAN'],
        ['TargetSwAddress', 'VOID*'],
        ['TargetHwAddress', 'VOID*'],
        ['TimeoutValue', 'UINT32'],
        ['Overwrite', 'BOOLEAN'],
      ]),
      fn('Find', [
        ['This', 'EFI_ARP_PROTOCOL*'],
        ['BySwAddress', 'BOOLEAN'],
        ['AddressBuffer', 'VOID*'],
        ['EntryLength', 'UINT32*', 'out'],
        ['EntryCount', 'UINT32*', 'out'],
        ['Entries', 'EFI_ARP_FIND_DATA**', 'out'],
        ['Refresh', 'BOOLEAN'],
      ]),
      fn('Delete', [
        ['This', 'EFI_ARP_PROTOCOL*'],
        ['BySwAddress', 'BOOLEAN'],
        ['AddressBuffer', 'VOID*'],
      ]),
      fn('Flush', [['This', 'EFI_ARP_PROTOCOL*']]),
      fn('Request', [
        ['This', 'EFI_ARP_PROTOCOL*'],
        ['TargetSwAddress', 'VOID*'],
        ['ResolvedEvent', 'EFI_EVENT'],
        ['TargetHwAddress', 'VOID*', 'out'],
      ]),
      fn('Cancel', [
        ['This', 'EFI_ARP_PROTOCOL*'],
        ['TargetSwAddress', 'VOID*'],
        ['ResolvedEvent', 'EFI_EVENT'],
      ]),
    ],
  }),

  EFI_ARP_SERVICE_BINDING_PROTOCOL: serviceBinding(
    'EFI_ARP_SERVICE_BINDING_PROTOCOL', 'UEFI 2.11 §29.1',
  ),

  EFI_IP4_PROTOCOL: iface('EFI_IP4_PROTOCOL', {
    spec: 'UEFI 2.11 §28.3',
    methods: [
      fn('GetModeData', [
        ['This', 'EFI_IP4_PROTOCOL*'],
        ['Ip4ModeData', 'EFI_IP4_MODE_DATA*', 'out'],
        ['MnpConfigData', 'EFI_MANAGED_NETWORK_CONFIG_DATA*', 'out'],
        ['SnpModeData', 'EFI_SIMPLE_NETWORK_MODE*', 'out'],
      ]),
      fn('Configure', [
        ['This', 'EFI_IP4_PROTOCOL*'],
        ['IpConfigData', 'EFI_IP4_CONFIG_DATA*'],
      ]),
      fn('Groups', [
        ['This', 'EFI_IP4_PROTOCOL*'],
        ['JoinFlag', 'BOOLEAN'],
        ['GroupAddress', 'EFI_IPv4_ADDRESS*'],
      ]),
      fn('Routes', [
        ['This', 'EFI_IP4_PROTOCOL*'],
        ['DeleteRoute', 'BOOLEAN'],
        ['SubnetAddress', 'EFI_IPv4_ADDRESS*'],
        ['SubnetMask', 'EFI_IPv4_ADDRESS*'],
        ['GatewayAddress', 'EFI_IPv4_ADDRESS*'],
      ]),
      fn('Transmit', [
        ['This', 'EFI_IP4_PROTOCOL*'],
        ['Token', 'EFI_IP4_COMPLETION_TOKEN*'],
      ]),
      fn('Receive', [
        ['This', 'EFI_IP4_PROTOCOL*'],
        ['Token', 'EFI_IP4_COMPLETION_TOKEN*'],
      ]),
      fn('Cancel', [
        ['This', 'EFI_IP4_PROTOCOL*'],
        ['Token', 'EFI_IP4_COMPLETION_TOKEN*'],
      ]),
      fn('Poll', [['This', 'EFI_IP4_PROTOCOL*']]),
    ],
  }),

  EFI_IP4_SERVICE_BINDING_PROTOCOL: serviceBinding(
    'EFI_IP4_SERVICE_BINDING_PROTOCOL', 'UEFI 2.11 §28.3',
  ),

  EFI_IP4_CONFIG2_PROTOCOL: iface('EFI_IP4_CONFIG2_PROTOCOL', {
    spec: 'UEFI 2.11 §28.4',
    methods: [
      fn('SetData', [
        ['This', 'EFI_IP4_CONFIG2_PROTOCOL*'],
        ['DataType', 'EFI_IP4_CONFIG2_DATA_TYPE'],
        ['DataSize', 'UINTN'],
        ['Data', 'VOID*'],
      ]),
      fn('GetData', [
        ['This', 'EFI_IP4_CONFIG2_PROTOCOL*'],
        ['DataType', 'EFI_IP4_CONFIG2_DATA_TYPE'],
        ['DataSize', 'UINTN*', 'inout'],
        ['Data', 'VOID*'],
      ]),
      fn('RegisterDataNotify', [
        ['This', 'EFI_IP4_CONFIG2_PROTOCOL*'],
        ['DataType', 'EFI_IP4_CONFIG2_DATA_TYPE'],
        ['Event', 'EFI_EVENT'],
      ]),
      fn('UnregisterDataNotify', [
        ['This', 'EFI_IP4_CONFIG2_PROTOCOL*'],
        ['DataType', 'EFI_IP4_CONFIG2_DATA_TYPE'],
        ['Event', 'EFI_EVENT'],
      ]),
    ],
  }),

  EFI_TCP4_PROTOCOL: iface('EFI_TCP4_PROTOCOL', {
    spec: 'UEFI 2.11 §28.1',
    methods: [
      fn('GetModeData', [
        ['This', 'EFI_TCP4_PROTOCOL*'],
        ['Tcp4State', 'EFI_TCP4_CONNECTION_STATE*', 'out'],
        ['Tcp4ConfigData', 'EFI_TCP4_CONFIG_DATA*', 'out'],
        ['Ip4ModeData', 'EFI_IPv4_MODE_DATA*', 'out'],
        ['MnpConfigData', 'EFI_MANAGED_NETWORK_CONFIG_DATA*', 'out'],
        ['SnpModeData', 'EFI_SIMPLE_NETWORK_MODE*', 'out'],
      ]),
      fn('Configure', [
        ['This', 'EFI_TCP4_PROTOCOL*'],
        ['TcpConfigData', 'EFI_TCP4_CONFIG_DATA*'],
      ]),
      fn('Routes', [
        ['This', 'EFI_TCP4_PROTOCOL*'],
        ['DeleteRoute', 'BOOLEAN'],
        ['SubnetAddress', 'EFI_IPv4_ADDRESS*'],
        ['SubnetMask', 'EFI_IPv4_ADDRESS*'],
        ['GatewayAddress', 'EFI_IPv4_ADDRESS*'],
      ]),
      fn('Connect', [
        ['This', 'EFI_TCP4_PROTOCOL*'],
        ['ConnectionToken', 'EFI_TCP4_CONNECTION_TOKEN*'],
      ]),
      fn('Accept', [
        ['This', 'EFI_TCP4_PROTOCOL*'],
        ['ListenToken', 'EFI_TCP4_LISTEN_TOKEN*'],
      ]),
      fn('Transmit', [
        ['This', 'EFI_TCP4_PROTOCOL*'],
        ['Token', 'EFI_TCP4_IO_TOKEN*'],
      ]),
      fn('Receive', [
        ['This', 'EFI_TCP4_PROTOCOL*'],
        ['Token', 'EFI_TCP4_IO_TOKEN*'],
      ]),
      fn('Close', [
        ['This', 'EFI_TCP4_PROTOCOL*'],
        ['CloseToken', 'EFI_TCP4_CLOSE_TOKEN*'],
      ]),
      fn('Cancel', [
        ['This', 'EFI_TCP4_PROTOCOL*'],
        ['Token', 'EFI_TCP4_COMPLETION_TOKEN*'],
      ]),
      fn('Poll', [['This', 'EFI_TCP4_PROTOCOL*']]),
    ],
  }),

  EFI_TCP4_SERVICE_BINDING_PROTOCOL: serviceBinding(
    'EFI_TCP4_SERVICE_BINDING_PROTOCOL', 'UEFI 2.11 §28.1',
  ),

  EFI_UDP4_PROTOCOL: iface('EFI_UDP4_PROTOCOL', {
    spec: 'UEFI 2.11 §28.7',
    methods: [
      fn('GetModeData', [
        ['This', 'EFI_UDP4_PROTOCOL*'],
        ['Udp4ConfigData', 'EFI_UDP4_CONFIG_DATA*', 'out'],
        ['Ip4ModeData', 'EFI_IP4_MODE_DATA*', 'out'],
        ['MnpConfigData', 'EFI_MANAGED_NETWORK_CONFIG_DATA*', 'out'],
        ['SnpModeData', 'EFI_SIMPLE_NETWORK_MODE*', 'out'],
      ]),
      fn('Configure', [
        ['This', 'EFI_UDP4_PROTOCOL*'],
        ['UdpConfigData', 'EFI_UDP4_CONFIG_DATA*'],
      ]),
      fn('Groups', [
        ['This', 'EFI_UDP4_PROTOCOL*'],
        ['JoinFlag', 'BOOLEAN'],
        ['MulticastAddress', 'EFI_IPv4_ADDRESS*'],
      ]),
      fn('Routes', [
        ['This', 'EFI_UDP4_PROTOCOL*'],
        ['DeleteRoute', 'BOOLEAN'],
        ['SubnetAddress', 'EFI_IPv4_ADDRESS*'],
        ['SubnetMask', 'EFI_IPv4_ADDRESS*'],
        ['GatewayAddress', 'EFI_IPv4_ADDRESS*'],
      ]),
      fn('Transmit', [
        ['This', 'EFI_UDP4_PROTOCOL*'],
        ['Token', 'EFI_UDP4_COMPLETION_TOKEN*'],
      ]),
      fn('Receive', [
        ['This', 'EFI_UDP4_PROTOCOL*'],
        ['Token', 'EFI_UDP4_COMPLETION_TOKEN*'],
      ]),
      fn('Cancel', [
        ['This', 'EFI_UDP4_PROTOCOL*'],
        ['Token', 'EFI_UDP4_COMPLETION_TOKEN*'],
      ]),
      fn('Poll', [['This', 'EFI_UDP4_PROTOCOL*']]),
    ],
  }),

  EFI_UDP4_SERVICE_BINDING_PROTOCOL: serviceBinding(
    'EFI_UDP4_SERVICE_BINDING_PROTOCOL', 'UEFI 2.11 §28.7',
  ),

  EFI_DHCP4_PROTOCOL: iface('EFI_DHCP4_PROTOCOL', {
    spec: 'UEFI 2.11 §29.2',
    methods: [
      fn('GetModeData', [
        ['This', 'EFI_DHCP4_PROTOCOL*'],
        ['Dhcp4ModeData', 'EFI_DHCP4_MODE_DATA*', 'out'],
      ]),
      fn('Configure', [
        ['This', 'EFI_DHCP4_PROTOCOL*'],
        ['Dhcp4CfgData', 'EFI_DHCP4_CONFIG_DATA*'],
      ]),
      fn('Start', [
        ['This', 'EFI_DHCP4_PROTOCOL*'],
        ['CompletionEvent', 'EFI_EVENT'],
      ]),
      fn('RenewRebind', [
        ['This', 'EFI_DHCP4_PROTOCOL*'],
        ['RebindRequest', 'BOOLEAN'],
        ['CompletionEvent', 'EFI_EVENT'],
      ]),
      fn('Release', [['This', 'EFI_DHCP4_PROTOCOL*']]),
      fn('Stop', [['This', 'EFI_DHCP4_PROTOCOL*']]),
      fn('Build', [
        ['This', 'EFI_DHCP4_PROTOCOL*'],
        ['SeedPacket', 'EFI_DHCP4_PACKET*'],
        ['DeleteCount', 'UINT32'],
        ['DeleteList', 'UINT8*'],
        ['AppendCount', 'UINT32'],
        ['AppendList', 'EFI_DHCP4_PACKET_OPTION**'],
        ['NewPacket', 'EFI_DHCP4_PACKET**', 'out'],
      ]),
      fn('TransmitReceive', [
        ['This', 'EFI_DHCP4_PROTOCOL*'],
        ['Token', 'EFI_DHCP4_TRANSMIT_RECEIVE_TOKEN*'],
      ]),
      fn('Parse', [
        ['This', 'EFI_DHCP4_PROTOCOL*'],
        ['Packet', 'EFI_DHCP4_PACKET*'],
        ['OptionCount', 'UINT32*', 'inout'],
        ['PacketOptionList', 'EFI_DHCP4_PACKET_OPTION**', 'inout'],
      ]),
    ],
  }),

  EFI_DHCP4_SERVICE_BINDING_PROTOCOL: serviceBinding(
    'EFI_DHCP4_SERVICE_BINDING_PROTOCOL', 'UEFI 2.11 §29.2',
  ),

  EFI_DNS4_PROTOCOL: iface('EFI_DNS4_PROTOCOL', {
    spec: 'UEFI 2.11 §29.4',
    methods: [
      fn('GetModeData', [
        ['This', 'EFI_DNS4_PROTOCOL*'],
        ['DnsModeData', 'EFI_DNS4_MODE_DATA*', 'out'],
      ]),
      fn('Configure', [
        ['This', 'EFI_DNS4_PROTOCOL*'],
        ['DnsConfigData', 'EFI_DNS4_CONFIG_DATA*'],
      ]),
      fn('HostNameToIp', [
        ['This', 'EFI_DNS4_PROTOCOL*'],
        ['HostName', 'CHAR16*'],
        ['Token', 'EFI_DNS4_COMPLETION_TOKEN*'],
      ]),
      fn('IpToHostName', [
        ['This', 'EFI_DNS4_PROTOCOL*'],
        ['IpAddress', 'EFI_IPv4_ADDRESS'],
        ['Token', 'EFI_DNS4_COMPLETION_TOKEN*'],
      ]),
      fn('GeneralLookUp', [
        ['This', 'EFI_DNS4_PROTOCOL*'],
        ['QName', 'CHAR8*'],
        ['QType', 'UINT16'],
        ['QClass', 'UINT16'],
        ['Token', 'EFI_DNS4_COMPLETION_TOKEN*'],
      ]),
      fn('UpdateDnsCache', [
        ['This', 'EFI_DNS4_PROTOCOL*'],
        ['DeleteFlag', 'BOOLEAN'],
        ['Override', 'BOOLEAN'],
        ['DnsCacheEntry', 'EFI_DNS4_CACHE_ENTRY'],
      ]),
      fn('Poll', [['This', 'EFI_DNS4_PROTOCOL*']]),
      fn('Cancel', [
        ['This', 'EFI_DNS4_PROTOCOL*'],
        ['Token', 'EFI_DNS4_COMPLETION_TOKEN*'],
      ]),
    ],
  }),

  EFI_DNS4_SERVICE_BINDING_PROTOCOL: serviceBinding(
    'EFI_DNS4_SERVICE_BINDING_PROTOCOL', 'UEFI 2.11 §29.4',
  ),

  EFI_HTTP_PROTOCOL: iface('EFI_HTTP_PROTOCOL', {
    spec: 'UEFI 2.11 §29.6',
    methods: [
      fn('GetModeData', [
        ['This', 'EFI_HTTP_PROTOCOL*'],
        ['HttpConfigData', 'EFI_HTTP_CONFIG_DATA*', 'out'],
      ]),
      fn('Configure', [
        ['This', 'EFI_HTTP_PROTOCOL*'],
        ['HttpConfigData', 'EFI_HTTP_CONFIG_DATA*'],
      ]),
      fn('Request', [
        ['This', 'EFI_HTTP_PROTOCOL*'],
        ['Token', 'EFI_HTTP_TOKEN*'],
      ]),
      fn('Cancel', [
        ['This', 'EFI_HTTP_PROTOCOL*'],
        ['Token', 'EFI_HTTP_TOKEN*'],
      ]),
      fn('Response', [
        ['This', 'EFI_HTTP_PROTOCOL*'],
        ['Token', 'EFI_HTTP_TOKEN*'],
      ]),
      fn('Poll', [['This', 'EFI_HTTP_PROTOCOL*']]),
    ],
  }),

  EFI_HTTP_SERVICE_BINDING_PROTOCOL: serviceBinding(
    'EFI_HTTP_SERVICE_BINDING_PROTOCOL', 'UEFI 2.11 §29.6',
  ),

  EFI_HTTP_UTILITIES_PROTOCOL: iface('EFI_HTTP_UTILITIES_PROTOCOL', {
    spec: 'UEFI 2.11 §29.6',
    methods: [
      fn('Build', [
        ['This', 'EFI_HTTP_UTILITIES_PROTOCOL*'],
        ['SeedMessageSize', 'UINTN'],
        ['SeedMessage', 'VOID*'],
        ['DeleteCount', 'UINTN'],
        ['DeleteList', 'CHAR8**'],
        ['AppendCount', 'UINTN'],
        ['AppendList', 'EFI_HTTP_HEADER**'],
        ['NewMessageSize', 'UINTN*', 'out'],
        ['NewMessage', 'VOID**', 'out'],
      ]),
      // The 2.11 prototype spells This as EFI_HTTP_PROTOCOL*; its parameter
      // description and the interface structure both say
      // EFI_HTTP_UTILITIES_PROTOCOL, which is what the ABI passes.
      fn('Parse', [
        ['This', 'EFI_HTTP_UTILITIES_PROTOCOL*'],
        ['HttpMessage', 'CHAR8*'],
        ['HttpMessageSize', 'UINTN'],
        ['HeaderFields', 'EFI_HTTP_HEADER**', 'out'],
        ['FieldCount', 'UINTN*', 'out'],
      ]),
    ],
  }),

  EFI_TLS_PROTOCOL: iface('EFI_TLS_PROTOCOL', {
    spec: 'UEFI 2.11 §28.9',
    methods: [
      fn('SetSessionData', [
        ['This', 'EFI_TLS_PROTOCOL*'],
        ['DataType', 'EFI_TLS_SESSION_DATA_TYPE'],
        ['Data', 'VOID*'],
        ['DataSize', 'UINTN'],
      ]),
      fn('GetSessionData', [
        ['This', 'EFI_TLS_PROTOCOL*'],
        ['DataType', 'EFI_TLS_SESSION_DATA_TYPE'],
        ['Data', 'VOID*', 'inout'],
        ['DataSize', 'UINTN*', 'inout'],
      ]),
      fn('BuildResponsePacket', [
        ['This', 'EFI_TLS_PROTOCOL*'],
        ['RequestBuffer', 'UINT8*'],
        ['RequestSize', 'UINTN'],
        ['Buffer', 'UINT8*', 'out'],
        ['BufferSize', 'UINTN*', 'inout'],
      ]),
      fn('ProcessPacket', [
        ['This', 'EFI_TLS_PROTOCOL*'],
        ['FragmentTable', 'EFI_TLS_FRAGMENT_DATA**', 'inout'],
        ['FragmentCount', 'UINT32*', 'inout'],
        ['CryptMode', 'EFI_TLS_CRYPT_MODE'],
      ]),
    ],
  }),

  EFI_TLS_SERVICE_BINDING_PROTOCOL: serviceBinding(
    'EFI_TLS_SERVICE_BINDING_PROTOCOL', 'UEFI 2.11 §28.9',
  ),

  EFI_TLS_CONFIGURATION_PROTOCOL: iface('EFI_TLS_CONFIGURATION_PROTOCOL', {
    spec: 'UEFI 2.11 §28.9',
    methods: [
      fn('SetData', [
        ['This', 'EFI_TLS_CONFIGURATION_PROTOCOL*'],
        ['DataType', 'EFI_TLS_CONFIG_DATA_TYPE'],
        ['Data', 'VOID*'],
        ['DataSize', 'UINTN'],
      ]),
      fn('GetData', [
        ['This', 'EFI_TLS_CONFIGURATION_PROTOCOL*'],
        ['DataType', 'EFI_TLS_CONFIG_DATA_TYPE'],
        ['Data', 'VOID*', 'inout'],
        ['DataSize', 'UINTN*', 'inout'],
      ]),
    ],
  }),

  // -------------------------------------------------------------- bluetooth
  EFI_BLUETOOTH_HC_PROTOCOL: iface('EFI_BLUETOOTH_HC_PROTOCOL', {
    spec: 'UEFI 2.11 §26.1',
    methods: [
      fn('SendCommand', [
        ['This', 'EFI_BLUETOOTH_HC_PROTOCOL*'],
        ['BufferSize', 'UINTN*', 'inout'],
        ['Buffer', 'VOID*'],
        ['Timeout', 'UINTN'],
      ]),
      fn('ReceiveEvent', [
        ['This', 'EFI_BLUETOOTH_HC_PROTOCOL*'],
        ['BufferSize', 'UINTN*', 'inout'],
        ['Buffer', 'VOID*', 'out'],
        ['Timeout', 'UINTN'],
      ]),
      fn('AsyncReceiveEvent', [
        ['This', 'EFI_BLUETOOTH_HC_PROTOCOL*'],
        ['IsNewTransfer', 'BOOLEAN'],
        ['PollingInterval', 'UINTN'],
        ['DataLength', 'UINTN'],
        ['Callback', 'EFI_BLUETOOTH_HC_ASYNC_FUNC_CALLBACK'],
        ['Context', 'VOID*'],
      ]),
      fn('SendACLData', [
        ['This', 'EFI_BLUETOOTH_HC_PROTOCOL*'],
        ['BufferSize', 'UINTN*', 'inout'],
        ['Buffer', 'VOID*'],
        ['Timeout', 'UINTN'],
      ]),
      fn('ReceiveACLData', [
        ['This', 'EFI_BLUETOOTH_HC_PROTOCOL*'],
        ['BufferSize', 'UINTN*', 'inout'],
        ['Buffer', 'VOID*', 'out'],
        ['Timeout', 'UINTN'],
      ]),
      fn('AsyncReceiveACLData', [
        ['This', 'EFI_BLUETOOTH_HC_PROTOCOL*'],
        ['IsNewTransfer', 'BOOLEAN'],
        ['PollingInterval', 'UINTN'],
        ['DataLength', 'UINTN'],
        ['Callback', 'EFI_BLUETOOTH_HC_ASYNC_FUNC_CALLBACK'],
        ['Context', 'VOID*'],
      ]),
      fn('SendSCOData', [
        ['This', 'EFI_BLUETOOTH_HC_PROTOCOL*'],
        ['BufferSize', 'UINTN*', 'inout'],
        ['Buffer', 'VOID*'],
        ['Timeout', 'UINTN'],
      ]),
      fn('ReceiveSCOData', [
        ['This', 'EFI_BLUETOOTH_HC_PROTOCOL*'],
        ['BufferSize', 'UINTN*', 'inout'],
        ['Buffer', 'VOID*', 'out'],
        ['Timeout', 'UINTN'],
      ]),
      fn('AsyncReceiveSCOData', [
        ['This', 'EFI_BLUETOOTH_HC_PROTOCOL*'],
        ['IsNewTransfer', 'BOOLEAN'],
        ['PollingInterval', 'UINTN'],
        ['DataLength', 'UINTN'],
        ['Callback', 'EFI_BLUETOOTH_HC_ASYNC_FUNC_CALLBACK'],
        ['Context', 'VOID*'],
      ]),
    ],
  }),

  EFI_BLUETOOTH_IO_SERVICE_BINDING_PROTOCOL: iface(
    'EFI_BLUETOOTH_IO_SERVICE_BINDING_PROTOCOL',
    {
      spec: 'UEFI 2.11 §26.2.1',
      methods: [
        fn('CreateChild', [['This', 'EFI_SERVICE_BINDING_PROTOCOL*'], ['ChildHandle', 'EFI_HANDLE*', 'out']]),
        fn('DestroyChild', [['This', 'EFI_SERVICE_BINDING_PROTOCOL*'], ['ChildHandle', 'EFI_HANDLE']]),
      ],
    },
  ),

  EFI_BLUETOOTH_IO_PROTOCOL: iface('EFI_BLUETOOTH_IO_PROTOCOL', {
    spec: 'UEFI 2.11 §26.2.2',
    methods: [
      fn('GetDeviceInfo', [
        ['This', 'EFI_BLUETOOTH_IO_PROTOCOL*'],
        ['DeviceInfoSize', 'UINTN*', 'out'],
        ['DeviceInfo', 'VOID**', 'out'],
      ]),
      fn('GetSdpInfo', [
        ['This', 'EFI_BLUETOOTH_IO_PROTOCOL*'],
        ['SdpInfoSize', 'UINTN*', 'out'],
        ['SdpInfo', 'VOID**', 'out'],
      ]),
      fn('L2CapRawSend', [
        ['This', 'EFI_BLUETOOTH_IO_PROTOCOL*'],
        ['BufferSize', 'UINTN*', 'inout'],
        ['Buffer', 'VOID*'],
        ['Timeout', 'UINTN'],
      ]),
      fn('L2CapRawReceive', [
        ['This', 'EFI_BLUETOOTH_IO_PROTOCOL*'],
        ['BufferSize', 'UINTN*', 'inout'],
        ['Buffer', 'VOID*', 'out'],
        ['Timeout', 'UINTN'],
      ]),
      fn('L2CapRawAsyncReceive', [
        ['This', 'EFI_BLUETOOTH_IO_PROTOCOL*'],
        ['IsNewTransfer', 'BOOLEAN'],
        ['PollingInterval', 'UINTN'],
        ['DataLength', 'UINTN'],
        ['Callback', 'EFI_BLUETOOTH_IO_ASYNC_FUNC_CALLBACK'],
        ['Context', 'VOID*'],
      ]),
      fn('L2CapSend', [
        ['This', 'EFI_BLUETOOTH_IO_PROTOCOL*'],
        ['Handle', 'EFI_HANDLE'],
        ['BufferSize', 'UINTN*', 'inout'],
        ['Buffer', 'VOID*'],
        ['Timeout', 'UINTN'],
      ]),
      fn('L2CapReceive', [
        ['This', 'EFI_BLUETOOTH_IO_PROTOCOL*'],
        ['Handle', 'EFI_HANDLE'],
        ['BufferSize', 'UINTN*', 'out'],
        ['Buffer', 'VOID**', 'out'],
        ['Timeout', 'UINTN'],
      ]),
      fn('L2CapAsyncReceive', [
        ['This', 'EFI_BLUETOOTH_IO_PROTOCOL*'],
        ['Handle', 'EFI_HANDLE'],
        ['Callback', 'EFI_BLUETOOTH_IO_CHANNEL_SERVICE_CALLBACK'],
        ['Context', 'VOID*'],
      ]),
      fn('L2CapConnect', [
        ['This', 'EFI_BLUETOOTH_IO_PROTOCOL*'],
        ['Handle', 'EFI_HANDLE*', 'out'],
        ['Psm', 'UINT16'],
        ['Mtu', 'UINT16'],
        ['Callback', 'EFI_BLUETOOTH_IO_CHANNEL_SERVICE_CALLBACK'],
        ['Context', 'VOID*'],
      ]),
      fn('L2CapDisconnect', [
        ['This', 'EFI_BLUETOOTH_IO_PROTOCOL*'],
        ['Handle', 'EFI_HANDLE'],
      ]),
      fn('L2CapRegisterService', [
        ['This', 'EFI_BLUETOOTH_IO_PROTOCOL*'],
        ['Handle', 'EFI_HANDLE*', 'out'],
        ['Psm', 'UINT16'],
        ['Mtu', 'UINT16'],
        ['Callback', 'EFI_BLUETOOTH_IO_CHANNEL_SERVICE_CALLBACK'],
        ['Context', 'VOID*'],
      ]),
    ],
  }),

  EFI_BLUETOOTH_CONFIG_PROTOCOL: iface('EFI_BLUETOOTH_CONFIG_PROTOCOL', {
    spec: 'UEFI 2.11 §26.3',
    methods: [
      fn('Init', [['This', 'EFI_BLUETOOTH_CONFIG_PROTOCOL*']]),
      fn('Scan', [
        ['This', 'EFI_BLUETOOTH_CONFIG_PROTOCOL*'],
        ['ReScan', 'BOOLEAN'],
        ['ScanType', 'UINT8'],
        ['Callback', 'EFI_BLUETOOTH_CONFIG_SCAN_CALLBACK_FUNCTION'],
        ['Context', 'VOID*'],
      ]),
      fn('Connect', [
        ['This', 'EFI_BLUETOOTH_CONFIG_PROTOCOL*'],
        ['BD_ADDR', 'BLUETOOTH_ADDRESS*'],
      ]),
      fn('Disconnect', [
        ['This', 'EFI_BLUETOOTH_CONFIG_PROTOCOL*'],
        ['BD_ADDR', 'BLUETOOTH_ADDRESS*'],
        ['Reason', 'UINT8*'],
      ]),
      fn('GetData', [
        ['This', 'EFI_BLUETOOTH_CONFIG_PROTOCOL*'],
        ['DataType', 'EFI_BLUETOOTH_CONFIG_DATA_TYPE'],
        ['DataSize', 'UINTN*', 'inout'],
        ['Data', 'VOID*', 'inout'],
      ]),
      fn('SetData', [
        ['This', 'EFI_BLUETOOTH_CONFIG_PROTOCOL*'],
        ['DataType', 'EFI_BLUETOOTH_CONFIG_DATA_TYPE'],
        ['DataSize', 'UINTN'],
        ['Data', 'VOID*'],
      ]),
      fn('GetRemoteData', [
        ['This', 'EFI_BLUETOOTH_CONFIG_PROTOCOL*'],
        ['DataType', 'EFI_BLUETOOTH_CONFIG_DATA_TYPE'],
        ['BDAddr', 'BLUETOOTH_ADDRESS*'],
        ['DataSize', 'UINTN*', 'inout'],
        ['Data', 'VOID*', 'inout'],
      ]),
      fn('RegisterPinCallback', [
        ['This', 'EFI_BLUETOOTH_CONFIG_PROTOCOL*'],
        ['Callback', 'EFI_BLUETOOTH_CONFIG_REGISTER_PIN_CALLBACK_FUNCTION*'],
        ['Context', 'VOID*'],
      ]),
      fn('RegisterGetLinkKeyCallback', [
        ['This', 'EFI_BLUETOOTH_CONFIG_PROTOCOL*'],
        ['Callback', 'EFI_BLUETOOTH_CONFIG_REGISTER_GET_LINK_KEY_CALLBACK_FUNCTION'],
        ['Context', 'VOID*'],
      ]),
      fn('RegisterSetLinkKeyCallback', [
        ['This', 'EFI_BLUETOOTH_CONFIG_PROTOCOL*'],
        ['Callback', 'EFI_BLUETOOTH_CONFIG_REGISTER_SET_LINK_KEY_CALLBACK_FUNCTION*'],
        ['Context', 'VOID*'],
      ]),
      fn('RegisterLinkConnectCompleteCallback', [
        ['This', 'EFI_BLUETOOTH_CONFIG_PROTOCOL*'],
        ['Callback', 'EFI_BLUETOOTH_CONFIG_REGISTER_CONNECT_COMPLETE_CALLBACK_FUNCTION'],
        ['Context', 'VOID*'],
      ]),
    ],
  }),

  EFI_BLUETOOTH_ATTRIBUTE_PROTOCOL: iface('EFI_BLUETOOTH_ATTRIBUTE_PROTOCOL', {
    spec: 'UEFI 2.11 §26.4',
    methods: [
      fn('SendRequest', [
        ['This', 'EFI_BLUETOOTH_ATTRIBUTE_PROTOCOL*'],
        ['Data', 'VOID*'],
        ['DataLength', 'UINTN'],
        ['Callback', 'EFI_BLUETOOTH_ATTRIBUTE_CALLBACK_FUNCTION'],
        ['Context', 'VOID*'],
      ]),
      fn('RegisterForServerNotification', [
        ['This', 'EFI_BLUETOOTH_ATTRIBUTE_PROTOCOL*'],
        ['Callback', 'EFI_BLUETOOTH_ATTRIBUTE_CALLBACK_FUNCTION'],
        ['Context', 'VOID*'],
      ]),
      fn('GetServiceInfo', [
        ['This', 'EFI_BLUETOOTH_ATTRIBUTE_PROTOCOL*'],
        ['ServiceInfoSize', 'UINTN*', 'out'],
        ['ServiceInfo', 'VOID**', 'out'],
      ]),
      fn('GetDeviceInfo', [
        ['This', 'EFI_BLUETOOTH_ATTRIBUTE_PROTOCOL*'],
        ['DeviceInfoSize', 'UINTN*', 'out'],
        ['DeviceInfo', 'VOID**', 'out'],
      ]),
    ],
  }),

  EFI_BLUETOOTH_LE_CONFIG_PROTOCOL: iface('EFI_BLUETOOTH_LE_CONFIG_PROTOCOL', {
    spec: 'UEFI 2.11 §26.5',
    methods: [
      fn('Init', [['This', 'EFI_BLUETOOTH_LE_CONFIG_PROTOCOL*']]),
      fn('Scan', [
        ['This', 'EFI_BLUETOOTH_LE_CONFIG_PROTOCOL*'],
        ['ReScan', 'BOOLEAN'],
        ['Timeout', 'UINT32'],
        ['ScanParameter', 'EFI_BLUETOOTH_LE_CONFIG_SCAN_PARAMETER*'],
        ['Callback', 'EFI_BLUETOOTH_LE_CONFIG_SCAN_CALLBACK_FUNCTION'],
        ['Context', 'VOID*'],
      ]),
      fn('Connect', [
        ['This', 'EFI_BLUETOOTH_LE_CONFIG_PROTOCOL*'],
        ['AutoReconnect', 'BOOLEAN'],
        ['DoBonding', 'BOOLEAN'],
        ['ConnectParameter', 'EFI_BLUETOOTH_LE_CONFIG_CONNECT_PARAMETER*'],
        ['BD_ADDR', 'BLUETOOTH_LE_ADDRESS*'],
      ]),
      fn('Disconnect', [
        ['This', 'EFI_BLUETOOTH_LE_CONFIG_PROTOCOL*'],
        ['BD_ADDR', 'BLUETOOTH_LE_ADDRESS*'],
        ['Reason', 'UINT8'],
      ]),
      fn('GetData', [
        ['This', 'EFI_BLUETOOTH_LE_CONFIG_PROTOCOL*'],
        ['DataType', 'EFI_BLUETOOTH_CONFIG_DATA_TYPE'],
        ['DataSize', 'UINTN*', 'inout'],
        ['Data', 'VOID*', 'inout'],
      ]),
      fn('SetData', [
        ['This', 'EFI_BLUETOOTH_LE_CONFIG_PROTOCOL*'],
        ['DataType', 'EFI_BLUETOOTH_CONFIG_DATA_TYPE'],
        ['DataSize', 'UINTN'],
        ['Data', 'VOID*'],
      ]),
      fn('GetRemoteData', [
        ['This', 'EFI_BLUETOOTH_LE_CONFIG_PROTOCOL*'],
        ['DataType', 'EFI_BLUETOOTH_CONFIG_DATA_TYPE'],
        ['BDAddr', 'BLUETOOTH_LE_ADDRESS*'],
        ['DataSize', 'UINTN*', 'inout'],
        ['Data', 'VOID*', 'inout'],
      ]),
      fn('RegisterSmpAuthCallback', [
        ['This', 'EFI_BLUETOOTH_LE_CONFIG_PROTOCOL*'],
        ['Callback', 'EFI_BLUETOOTH_LE_CONFIG_SMP_AUTH_CALLBACK'],
        ['Context', 'VOID*'],
      ]),
      fn('SendSmpAuthData', [
        ['This', 'EFI_BLUETOOTH_LE_CONFIG_PROTOCOL*'],
        ['Data', 'VOID*'],
        ['DataSize', 'UINTN'],
      ]),
      fn('RegisterSmpGetDataCallback', [
        ['This', 'EFI_BLUETOOTH_LE_CONFIG_PROTOCOL*'],
        ['Callback', 'EFI_BLUETOOTH_LE_CONFIG_SMP_GET_DATA_CALLBACK'],
        ['Context', 'VOID*'],
      ]),
      fn('RegisterSmpSetDataCallback', [
        ['This', 'EFI_BLUETOOTH_LE_CONFIG_PROTOCOL*'],
        ['Callback', 'EFI_BLUETOOTH_LE_CONFIG_SMP_SET_DATA_CALLBACK'],
        ['Context', 'VOID*'],
      ]),
      fn('RegisterLinkConnectCompleteCallback', [
        ['This', 'EFI_BLUETOOTH_LE_CONFIG_PROTOCOL*'],
        ['Callback', 'EFI_BLUETOOTH_LE_CONFIG_CONNECT_COMPLETE_CALLBACK'],
        ['Context', 'VOID*'],
      ]),
    ],
  }),

  // ------------------------------------------------------- vlan / wifi / eap
  EFI_VLAN_CONFIG_PROTOCOL: iface('EFI_VLAN_CONFIG_PROTOCOL', {
    spec: 'UEFI 2.11 §27.1',
    methods: [
      fn('Set', [
        ['This', 'EFI_VLAN_CONFIG_PROTOCOL*'],
        ['VlanId', 'UINT16'],
        ['Priority', 'UINT8'],
      ]),
      fn('Find', [
        ['This', 'EFI_VLAN_CONFIG_PROTOCOL*'],
        ['VlanId', 'UINT16*'],
        ['NumberOfVlan', 'UINT16*', 'out'],
        ['Entries', 'EFI_VLAN_FIND_DATA**', 'out'],
      ]),
      fn('Remove', [['This', 'EFI_VLAN_CONFIG_PROTOCOL*'], ['VlanId', 'UINT16']]),
    ],
  }),

  EFI_EAP_PROTOCOL: iface('EFI_EAP_PROTOCOL', {
    spec: 'UEFI 2.11 §27.2',
    methods: [
      fn('SetDesiredAuthMethod', [
        ['This', 'EFI_EAP_PROTOCOL*'],
        ['EapAuthType', 'UINT8'],
      ]),
      fn('RegisterAuthMethod', [
        ['This', 'EFI_EAP_PROTOCOL*'],
        ['EapAuthType', 'UINT8'],
        ['Handler', 'EFI_EAP_BUILD_RESPONSE_PACKET'],
      ]),
    ],
  }),

  EFI_EAP_MANAGEMENT2_PROTOCOL: iface('EFI_EAP_MANAGEMENT2_PROTOCOL', {
    spec: 'UEFI 2.11 §27.2.14',
    methods: [
      fn('GetKey', [
        ['This', 'EFI_EAP_MANAGEMENT2_PROTOCOL*'],
        ['Msk', 'UINT8*', 'inout'],
        ['MskSize', 'UINTN*', 'inout'],
        ['Emsk', 'UINT8*', 'inout'],
        ['EmskSize', 'UINT8*', 'inout'],
      ]),
    ],
  }),

  EFI_EAP_CONFIGURATION_PROTOCOL: iface('EFI_EAP_CONFIGURATION_PROTOCOL', {
    spec: 'UEFI 2.11 §27.2.16',
    methods: [
      fn('SetData', [
        ['This', 'EFI_EAP_CONFIGURATION_PROTOCOL*'],
        ['EapType', 'EFI_EAP_TYPE'],
        ['DataType', 'EFI_EAP_CONFIG_DATA_TYPE'],
        ['Data', 'VOID*'],
        ['DataSize', 'UINTN'],
      ]),
      fn('GetData', [
        ['This', 'EFI_EAP_CONFIGURATION_PROTOCOL*'],
        ['EapType', 'EFI_EAP_TYPE'],
        ['DataType', 'EFI_EAP_CONFIG_DATA_TYPE'],
        ['Data', 'VOID*', 'inout'],
        ['DataSize', 'UINTN*', 'inout'],
      ]),
    ],
  }),

  EFI_SUPPLICANT_SERVICE_BINDING_PROTOCOL: iface(
    'EFI_SUPPLICANT_SERVICE_BINDING_PROTOCOL',
    {
      spec: 'UEFI 2.11 §27.5.2',
      methods: [
        fn('CreateChild', [['This', 'EFI_SERVICE_BINDING_PROTOCOL*'], ['ChildHandle', 'EFI_HANDLE*', 'out']]),
        fn('DestroyChild', [['This', 'EFI_SERVICE_BINDING_PROTOCOL*'], ['ChildHandle', 'EFI_HANDLE']]),
      ],
    },
  ),

  EFI_SUPPLICANT_PROTOCOL: iface('EFI_SUPPLICANT_PROTOCOL', {
    spec: 'UEFI 2.11 §27.5.4',
    methods: [
      fn('BuildResponsePacket', [
        ['This', 'EFI_SUPPLICANT_PROTOCOL*'],
        ['RequestBuffer', 'UINT8*'],
        ['RequestBufferSize', 'UINTN'],
        ['Buffer', 'UINT8*', 'out'],
        ['BufferSize', 'UINTN*', 'inout'],
      ]),
      fn('ProcessPacket', [
        ['This', 'EFI_SUPPLICANT_PROTOCOL*'],
        ['FragmentTable', 'EFI_SUPPLICANT_FRAGMENT_DATA**', 'inout'],
        ['FragmentCount', 'UINT32*'],
        ['CryptMode', 'EFI_SUPPLICANT_CRYPT_MODE'],
      ]),
      fn('SetData', [
        ['This', 'EFI_SUPPLICANT_PROTOCOL*'],
        ['DataType', 'EFI_SUPPLICANT_DATA_TYPE'],
        ['Data', 'VOID*'],
        ['DataSize', 'UINTN'],
      ]),
      fn('GetData', [
        ['This', 'EFI_SUPPLICANT_PROTOCOL*'],
        ['DataType', 'EFI_SUPPLICANT_DATA_TYPE'],
        ['Data', 'UINT8*', 'out'],
        ['DataSize', 'UINTN*', 'inout'],
      ]),
    ],
  }),

  EFI_WIRELESS_MAC_CONNECTION_PROTOCOL: iface('EFI_WIRELESS_MAC_CONNECTION_PROTOCOL', {
    spec: 'UEFI 2.11 §27.3',
    methods: [
      fn('Scan', [
        ['This', 'EFI_WIRELESS_MAC_CONNECTION_PROTOCOL*'],
        ['Data', 'EFI_80211_SCAN_DATA_TOKEN*'],
      ]),
      fn('Associate', [
        ['This', 'EFI_WIRELESS_MAC_CONNECTION_PROTOCOL*'],
        ['Data', 'EFI_80211_ASSOCIATE_DATA_TOKEN*'],
      ]),
      fn('Disassociate', [
        ['This', 'EFI_WIRELESS_MAC_CONNECTION_PROTOCOL*'],
        ['Data', 'EFI_80211_DISASSOCIATE_DATA_TOKEN*'],
      ]),
      fn('Authenticate', [
        ['This', 'EFI_WIRELESS_MAC_CONNECTION_PROTOCOL*'],
        ['Data', 'EFI_80211_AUTHENTICATE_DATA_TOKEN*'],
      ]),
      fn('Deauthenticate', [
        ['This', 'EFI_WIRELESS_MAC_CONNECTION_PROTOCOL*'],
        ['Data', 'EFI_80211_DEAUTHENTICATE_DATA_TOKEN*'],
      ]),
    ],
  }),

  EFI_WIRELESS_MAC_CONNECTION_II_PROTOCOL: iface('EFI_WIRELESS_MAC_CONNECTION_II_PROTOCOL', {
    spec: 'UEFI 2.11 §27.4',
    methods: [
      fn('GetNetworks', [
        ['This', 'EFI_WIRELESS_MAC_CONNECTION_II_PROTOCOL*'],
        ['Token', 'EFI_80211_GET_NETWORKS_TOKEN*'],
      ]),
      fn('ConnectNetwork', [
        ['This', 'EFI_WIRELESS_MAC_CONNECTION_II_PROTOCOL*'],
        ['Token', 'EFI_80211_CONNECT_NETWORK_TOKEN*'],
      ]),
      fn('DisconnectNetwork', [
        ['This', 'EFI_WIRELESS_MAC_CONNECTION_II_PROTOCOL*'],
        ['Token', 'EFI_80211_DISCONNECT_NETWORK_TOKEN*'],
      ]),
    ],
  }),

  // ---------------------------------------------------------- bytecode / VM
  EFI_EBC_PROTOCOL: iface('EFI_EBC_PROTOCOL', {
    spec: 'UEFI 2.11 §22.11',
    methods: [
      fn('CreateThunk', [
        ['This', 'EFI_EBC_PROTOCOL*'],
        ['ImageHandle', 'EFI_HANDLE'],
        ['EbcEntryPoint', 'VOID*'],
        ['Thunk', 'VOID**', 'out'],
      ]),
      fn('UnloadImage', [['This', 'EFI_EBC_PROTOCOL*'], ['ImageHandle', 'EFI_HANDLE']]),
      fn('RegisterICacheFlush', [
        ['This', 'EFI_EBC_PROTOCOL*'],
        ['Flush', 'EBC_ICACHE_FLUSH'],
      ]),
      fn('GetVersion', [['This', 'EFI_EBC_PROTOCOL*'], ['Version', 'UINT64*', 'out']]),
    ],
  }),
});

/** Thrown when a protocol is named but its interface has not been described. */
export class UefiDefinitionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UefiDefinitionError';
  }
}

/**
 * A registry that merges the GUID catalog with the transcribed interfaces.
 * Both directions are indexed: by macro name and by canonical GUID.
 */
export class ProtocolRegistry {
  /**
   * @param {{catalog?: Record<string,string>, interfaces?: Record<string,object>}} [options]
   */
  constructor(options = {}) {
    const catalog = options.catalog || UEFI_PROTOCOL_GUIDS;
    const interfaces = options.interfaces || PROTOCOL_INTERFACES;
    this.byName = new Map();
    this.byGuid = new Map();

    for (const [name, guid] of Object.entries(catalog)) {
      const def = interfaces[name];
      this._add({
        name,
        guid: canonicalGuid(guid),
        spec: def ? def.spec : null,
        fields: def ? def.fields : null,
        methods: def ? def.methods : null,
        defined: Boolean(def),
      });
    }
    // Interfaces that carry a GUID not present in the protocol-only catalog
    // (for example a service-binding macro that lives in another table).
    for (const [name, def] of Object.entries(interfaces)) {
      if (this.byName.has(name)) continue;
      this._add({ ...def, defined: true });
    }
  }

  _add(def) {
    const frozen = Object.freeze(def);
    this.byName.set(frozen.name, frozen);
    if (frozen.guid) this.byGuid.set(canonicalGuid(frozen.guid), frozen);
    return frozen;
  }

  /** Look up by macro name or GUID. Returns `undefined` when unknown. */
  get(key) {
    if (typeof key !== 'string') throw new TypeError('protocol key must be a string');
    if (this.byName.has(key)) return this.byName.get(key);
    try {
      return this.byGuid.get(canonicalGuid(key));
    } catch {
      return undefined;
    }
  }

  /** Resolve a protocol or throw. */
  resolve(key) {
    const def = this.get(key);
    if (!def) throw new UefiDefinitionError(`unknown UEFI protocol: ${key}`);
    return def;
  }

  /**
   * Resolve a protocol and require that its services are transcribed.
   * A catalog-only protocol fails loudly instead of returning a stub.
   */
  requireInterface(key) {
    const def = this.resolve(key);
    if (!def.defined) {
      throw new UefiDefinitionError(
        `protocol ${def.name} (${def.guid}) is catalogued but its interface is not defined`,
      );
    }
    return def;
  }

  /** Register or replace a protocol definition (data, not branching). */
  define(definition) {
    if (!definition || typeof definition.name !== 'string') {
      throw new TypeError('defineProtocol: name is required');
    }
    if (!definition.guid) throw new TypeError(`defineProtocol: ${definition.name} needs a GUID`);
    return this._add({
      name: definition.name,
      guid: canonicalGuid(definition.guid),
      spec: definition.spec || null,
      fields: definition.fields ? Object.freeze(definition.fields) : null,
      methods: definition.methods ? Object.freeze(definition.methods) : null,
      defined: true,
    });
  }

  /** All known protocols, optionally only those with transcribed interfaces. */
  list(options = {}) {
    const all = [...this.byName.values()];
    const list = options.definedOnly ? all.filter((def) => def.defined) : all;
    return list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }
}

/** The default registry. */
export const protocols = new ProtocolRegistry();

/** Convenience wrappers over the default registry. */
export function getProtocol(key) {
  return protocols.get(key);
}

export function requireInterface(key) {
  return protocols.requireInterface(key);
}

export function defineProtocol(definition) {
  return protocols.define(definition);
}

/** List the protocols with a transcribed interface. */
export function definedProtocols() {
  return protocols.list({ definedOnly: true });
}

/**
 * Project a protocol definition to WebIDL. This is the bridge to Web APIs: the
 * generated interface names the services and their UEFI argument order without
 * pretending that pointers, `IN`/`OUT`, or EFI events map to JavaScript types.
 *
 * @param {string|object} protocol
 * @returns {string}
 */
export function protocolToWebIdl(protocol) {
  const def = typeof protocol === 'string' ? protocols.requireInterface(protocol) : protocol;
  if (!def || !def.defined) {
    throw new UefiDefinitionError(`protocol ${def?.name || protocol} has no defined interface`);
  }
  const lines = [];
  const spec = def.spec ? ` — ${def.spec}` : '';
  lines.push(`// ${def.name} — ${def.guid ? `GUID ${def.guid}` : 'no installable GUID'}${spec}`);
  lines.push(`interface ${def.name} {`);
  for (const f of def.fields || []) {
    lines.push(`  readonly attribute ${f.type} ${f.name};`);
  }
  for (const m of def.methods || []) {
    const args = m.args.map((a) => `${a.type} ${a.name}`).join(', ');
    lines.push(`  ${m.returns} ${m.name}(${args});`);
  }
  lines.push('};');
  return lines.join('\n');
}

/** Project every defined protocol to WebIDL, separated by blank lines. */
export function allProtocolsToWebIdl() {
  return definedProtocols().map(protocolToWebIdl).join('\n\n');
}

export { UEFI_GUIDS, UEFI_PROTOCOL_GUIDS };
export default protocols;
