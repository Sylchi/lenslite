/**
 * Pure-JS UEFI helpers: GUIDs, table offsets, status codes and a PE32+ image
 * writer/parser for EFI applications.
 *
 * This module is portable on purpose, like the rest of `lib/stdlib/`: plain
 * ECMAScript over `Uint8Array`, no `node:` imports, no `Buffer`, no `Math`.
 * The compiler's PE back end (`lib/lang/pe.js`) is a thin adapter over
 * `buildPe64`, while tests can parse the emitted image with `parsePe64`.
 *
 * The image layout is the conventional one used by EDK2:
 *
 *   DOS header (64) | PE signature | COFF header | PE32+ optional header
 *   .text (RVA 0x1000) | .data | .reloc
 *
 * `.data` carries a BSS extension (`VirtualSize > SizeOfRawData`) for the
 * bump-arena used by the freestanding runtime. Absolute 64-bit words inside
 * code and data are reported through the base-relocation directory, so the
 * firmware can load the image at any 4 KiB-aligned address.
 */

export const PE_MACHINE = Object.freeze({
  X64: 0x8664,
  ARM64: 0xaa64,
});

/** IMAGE_SUBSYSTEM_EFI_APPLICATION */
export const EFI_APPLICATION_SUBSYSTEM = 10;

export const IMAGE_FILE_EXECUTABLE_IMAGE = 0x0002;
export const IMAGE_FILE_LARGE_ADDRESS_AWARE = 0x0020;

export const SECTION_ALIGNMENT = 0x1000;
export const FILE_ALIGNMENT = 0x200;
export const DEFAULT_IMAGE_BASE = 0x140000000;
export const DEFAULT_TEXT_RVA = 0x1000;

const IMAGE_REL_BASED_DIR64 = 10;

const SCN_CODE = 0x60000020;      // CNT_CODE | MEM_EXECUTE | MEM_READ
const SCN_DATA = 0xc0000040;      // CNT_INITIALIZED_DATA | MEM_READ | MEM_WRITE
const SCN_RELOC = 0x42000040;     // CNT_INITIALIZED_DATA | MEM_DISCARDABLE | MEM_READ
const SCN_BSS = 0xc0000080;       // CNT_UNINITIALIZED_DATA | MEM_READ | MEM_WRITE

/** EFI_BOOT_SERVICES field offsets (UEFI 2.10, 8-byte aligned). */
export const BOOT_SERVICES = Object.freeze({
  RaiseTPL: 0,
  RestoreTPL: 8,
  AllocatePages: 16,
  FreePages: 24,
  GetMemoryMap: 32,
  AllocatePool: 64,
  FreePool: 72,
  CreateEvent: 80,
  SetTimer: 88,
  WaitForEvent: 96,
  SignalEvent: 104,
  CloseEvent: 112,
  CheckEvent: 120,
  InstallProtocolInterface: 128,
  ReinstallProtocolInterface: 136,
  UninstallProtocolInterface: 144,
  HandleProtocol: 152,
  Reserved: 160,
  RegisterProtocolNotify: 168,
  LocateHandle: 176,
  LocateDevicePath: 184,
  InstallConfigurationTable: 192,
  LoadImage: 200,
  StartImage: 208,
  Exit: 216,
  UnloadImage: 224,
  ExitBootServices: 232,
  GetNextMonotonicCount: 240,
  Stall: 248,
  SetWatchdogTimer: 256,
  ConnectController: 264,
  DisconnectController: 272,
  OpenProtocol: 280,
  CloseProtocol: 288,
  OpenProtocolInformation: 296,
  ProtocolsPerHandle: 304,
  LocateHandleBuffer: 312,
  LocateProtocol: 320,
  InstallMultipleProtocolInterfaces: 328,
  UninstallMultipleProtocolInterfaces: 336,
  CalculateCrc32: 344,
  CopyMem: 352,
  SetMem: 360,
  CreateEventEx: 368,
});

/** EFI_SYSTEM_TABLE field offsets (UEFI 2.10). */
export const SYSTEM_TABLE = Object.freeze({
  Hdr: 0,
  FirmwareVendor: 24,
  FirmwareRevision: 32,
  ConsoleInHandle: 40,
  ConIn: 48,
  ConsoleOutHandle: 56,
  ConOut: 64,
  StandardErrorHandle: 72,
  StdErr: 80,
  RuntimeServices: 88,
  BootServices: 96,
  NumberOfTableEntries: 104,
  ConfigurationTable: 112,
});

/** EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL field offsets. */
export const SIMPLE_TEXT_OUTPUT = Object.freeze({
  Reset: 0,
  OutputString: 8,
  TestString: 16,
  QueryMode: 24,
  SetMode: 32,
  SetAttribute: 40,
  ClearScreen: 48,
  SetCursorPosition: 56,
  EnableCursor: 64,
  Mode: 72,
});

export const MEMORY_TYPE = Object.freeze({
  Reserved: 0,
  LoaderCode: 1,
  LoaderData: 2,
  BootServicesCode: 3,
  BootServicesData: 4,
  RuntimeServicesCode: 5,
  RuntimeServicesData: 6,
  ConventionalMemory: 7,
  UnusableMemory: 8,
  ACPIReclaimMemory: 9,
  ACPIMemoryNVS: 10,
  MemoryMappedIO: 11,
  MemoryMappedIOPortSpace: 12,
  PalCode: 13,
  PersistentMemory: 14,
});

export const EFI_SUCCESS = 0n;
export const EFI_LOAD_ERROR = 0x8000000000000001n;
export const EFI_INVALID_PARAMETER = 0x8000000000000002n;
export const EFI_UNSUPPORTED = 0x8000000000000003n;
export const EFI_OUT_OF_RESOURCES = 0x8000000000000009n;
export const EFI_NOT_FOUND = 0x800000000000000en;

/** Well-known GUID strings (upper/lower case accepted by the helpers). */
export const GUID = Object.freeze({
  LoadedImage: '5b1b31a1-9562-11d2-8e3f-00a0c969723b',
  DevicePath: '09576e91-6d3f-11d2-8e39-00a0c969723b',
  SimpleFileSystem: '964e5b22-6459-11d2-8e39-00a0c969723b',
  FileInfo: '09576e92-6d3f-11d2-8e39-00a0c969723b',
  GraphicsOutput: '9042a9de-23dc-4a38-96fb-7aded080516a',
  GlobalVariable: '8be4df61-93ca-11d2-aa0d-00e098032b8c',
  ShellParameters: '752f3136-4e16-4fdc-a22a-e5f46812f4ca',
  SimpleTextInput: '387477c1-69c7-11d2-8e39-00a0c969723b',
  SimpleTextOutput: '387477c2-69c7-11d2-8e39-00a0c969723b',
});

/** @param {number} n @param {number} a */
function align(n, a) {
  return (n + a - 1) & ~(a - 1);
}

/** @param {number} a @param {number} b @returns {number} */
function max(a, b) {
  return a > b ? a : b;
}

/** @param {Uint8Array} b @param {number} o @param {number} v */
function w16(b, o, v) {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
}

/** @param {Uint8Array} b @param {number} o @param {number} v */
function w32(b, o, v) {
  b[o] = v & 0xff;
  b[o + 1] = (v >>> 8) & 0xff;
  b[o + 2] = (v >>> 16) & 0xff;
  b[o + 3] = (v >>> 24) & 0xff;
}

/** Write a 64-bit little-endian integer. `v` may be a BigInt. */
function w64(b, o, v) {
  let x = typeof v === 'bigint' ? v : BigInt(v);
  x = BigInt.asUintN(64, x);
  for (let i = 0; i < 8; i++) {
    b[o + i] = Number(x & 0xffn);
    x >>= 8n;
  }
}

/** @param {Uint8Array} b @param {number} o @returns {number} */
function r16(b, o) {
  return b[o] | (b[o + 1] << 8);
}

/** @param {Uint8Array} b @param {number} o @returns {number} */
function r32(b, o) {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] * 0x1000000)) >>> 0;
}

/** @param {Uint8Array} b @param {number} o @returns {number} */
function r64(b, o) {
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[o + i]);
  return Number(v);
}

/** @param {Uint8Array} b @param {number} o @param {string} s @param {number} n */
function writeName(b, o, s, n) {
  for (let i = 0; i < n; i++) b[o + i] = 0;
  for (let i = 0; i < s.length && i < n; i++) b[o + i] = s.charCodeAt(i) & 0xff;
}

/** @param {Uint8Array} b @param {number} o @param {number} n @returns {string} */
function readName(b, o, n) {
  let s = '';
  for (let i = 0; i < n; i++) {
    const c = b[o + i];
    if (c === 0) break;
    s += String.fromCharCode(c);
  }
  return s;
}

/**
 * Parse a textual GUID into its 16-byte on-disk representation.
 * UEFI stores the first three fields little-endian, the last two big-endian.
 * @param {string} text
 * @returns {Uint8Array}
 */
export function guidToBytes(text) {
  const s = String(text).trim().replace(/^\{|\}$/g, '');
  const parts = s.split('-');
  if (parts.length !== 5 || parts[0].length !== 8 || parts[1].length !== 4 ||
      parts[2].length !== 4 || parts[3].length !== 4 || parts[4].length !== 12) {
    throw new Error(`invalid GUID: ${text}`);
  }
  const hex = parts.join('');
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new Error(`invalid GUID: ${text}`);
  const out = new Uint8Array(16);
  const d1 = parseInt(parts[0], 16);
  const d2 = parseInt(parts[1], 16);
  const d3 = parseInt(parts[2], 16);
  w32(out, 0, d1);
  w16(out, 4, d2);
  w16(out, 6, d3);
  for (let i = 0; i < 2; i++) out[8 + i] = parseInt(parts[3].slice(i * 2, i * 2 + 2), 16);
  for (let i = 0; i < 6; i++) out[10 + i] = parseInt(parts[4].slice(i * 2, i * 2 + 2), 16);
  return out;
}

/**
 * Format a 16-byte GUID in the canonical `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`
 * spelling.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function guidToString(bytes) {
  if (!bytes || bytes.length < 16) throw new Error('guidToString: need 16 bytes');
  const h = (n, w) => n.toString(16).padStart(w, '0');
  const p1 = h(r32(bytes, 0), 8);
  const p2 = h(r16(bytes, 4), 4);
  const p3 = h(r16(bytes, 6), 4);
  const p4 = h(bytes[8], 2) + h(bytes[9], 2);
  let p5 = '';
  for (let i = 10; i < 16; i++) p5 += h(bytes[i], 2);
  return `${p1}-${p2}-${p3}-${p4}-${p5}`;
}

/** @param {Uint8Array} a @param {Uint8Array} b @returns {boolean} */
export function guidEqual(a, b) {
  if (!a || !b || a.length < 16 || b.length < 16) return false;
  for (let i = 0; i < 16; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Decode UTF-8 (lossy on malformed sequences) to a NUL-terminated UTF-16LE
 * byte buffer suitable for `EFI_SIMPLE_TEXT_OUTPUT_PROTOCOL.OutputString`.
 * @param {string|Uint8Array} input
 * @param {boolean} [terminate=true]
 * @returns {Uint8Array}
 */
export function utf8ToUtf16le(input, terminate = true) {
  const bytes = typeof input === 'string' ? utf8Bytes(input) : input;
  /** @type {number[]} */
  const units = [];
  for (let i = 0; i < bytes.length;) {
    const b0 = bytes[i++];
    let cp;
    if (b0 < 0x80) {
      cp = b0;
    } else if ((b0 & 0xe0) === 0xc0) {
      cp = ((b0 & 0x1f) << 6) | (bytes[i++] & 0x3f);
    } else if ((b0 & 0xf0) === 0xe0) {
      cp = ((b0 & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f);
    } else if ((b0 & 0xf8) === 0xf0) {
      cp = ((b0 & 0x07) << 18) | ((bytes[i++] & 0x3f) << 12) |
        ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f);
    } else {
      cp = 0xfffd;
    }
    if (!Number.isFinite(cp) || cp < 0) cp = 0xfffd;
    if (cp > 0xffff) {
      cp -= 0x10000;
      units.push(0xd800 | (cp >> 10), 0xdc00 | (cp & 0x3ff));
    } else {
      units.push(cp);
    }
  }
  if (terminate) units.push(0);
  const out = new Uint8Array(units.length * 2);
  for (let i = 0; i < units.length; i++) {
    out[i * 2] = units[i] & 0xff;
    out[i * 2 + 1] = (units[i] >>> 8) & 0xff;
  }
  return out;
}

/** Minimal UTF-8 encoder (kept local so this module stays dependency-free). */
function utf8Bytes(text) {
  /** @type {number[]} */
  const out = [];
  for (let i = 0; i < text.length; i++) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
      const lo = text.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
        i++;
      }
    }
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    }
  }
  return Uint8Array.from(out);
}

/** Offset of the PE checksum field inside a standard PE32+ image. */
export const CHECKSUM_OFFSET = 0x98;

/**
 * Compute the PE image checksum. The four checksum bytes are treated as zero,
 * every 16-bit little-endian word is accumulated, carries are folded twice and
 * the file length is added, exactly as `CheckSumMappedFile` does.
 * @param {Uint8Array} image
 * @param {number} [checksumOffset]
 * @returns {number}
 */
export function peChecksum(image, checksumOffset = CHECKSUM_OFFSET) {
  let sum = 0;
  const n = image.length;
  for (let i = 0; i < n; i += 2) {
    if (i === checksumOffset || i === checksumOffset + 2) continue;
    const lo = image[i];
    const hi = i + 1 < n ? image[i + 1] : 0;
    sum += lo | (hi << 8);
  }
  sum = (sum & 0xffff) + (sum - (sum & 0xffff)) / 0x10000;
  sum = (sum & 0xffff) + (sum - (sum & 0xffff)) / 0x10000;
  sum = (sum & 0xffff) + (sum - (sum & 0xffff)) / 0x10000;
  return ((sum & 0xffff) + n) >>> 0;
}

/**
 * Serialize base relocations (`IMAGE_REL_BASED_DIR64`) into `.reloc` bytes.
 * @param {number[]} rvas absolute RVAs of the 8-byte fields
 * @param {number} [baseRva=0] subtracted from each entry (the section RVA)
 * @returns {Uint8Array}
 */
export function buildRelocations(rvas, baseRva = 0) {
  /** @type {Map<number, number[]>} */
  const pages = new Map();
  for (const rva0 of rvas) {
    const rva = Number(rva0) - baseRva;
    if (!Number.isInteger(rva) || rva < 0) throw new Error(`invalid relocation RVA ${rva0}`);
    const page = rva >>> 12;
    const off = rva & 0xfff;
    let list = pages.get(page);
    if (!list) pages.set(page, list = []);
    list.push(off);
  }
  const pageKeys = [...pages.keys()].sort((a, b) => a - b);
  /** @type {number[]} */
  const out = [];
  for (const page of pageKeys) {
    const offsets = pages.get(page).slice().sort((a, b) => a - b);
    const blockSize = 8 + offsets.length * 2;
    const padded = align(blockSize, 4);
    const block = new Uint8Array(padded);
    w32(block, 0, page * 0x1000);
    // SizeOfBlock includes the padding: EDK2 rejects blocks whose size is not
    // a multiple of 4, and the next block starts at this boundary.
    w32(block, 4, padded);
    offsets.forEach((off, i) => {
      w16(block, 8 + i * 2, (IMAGE_REL_BASED_DIR64 << 12) | off);
    });
    for (let i = 0; i < padded; i++) out.push(block[i]);
  }
  return Uint8Array.from(out);
}

/**
 * Build a PE32+ EFI application image.
 *
 * @param {{
 *   text: Uint8Array,
 *   data?: Uint8Array,
 *   entry: number,          // RVA of the entry instruction
 *   machine: number,        // PE_MACHINE.X64 or PE_MACHINE.ARM64
 *   imageBase?: number,
 *   textRva?: number,
 *   subsystem?: number,
 *   characteristics?: number,
 *   relocations?: number[], // absolute RVAs of DIR64 fields
 *   heap?: {metaOff: number, bytes: number}|null,
 *   stackReserve?: number,
 *   stackCommit?: number,
 *   heapReserve?: number,
 *   heapCommit?: number,
 * }} input
 * @returns {Uint8Array}
 */
export function buildPe64(input) {
  const text = input.text || new Uint8Array(0);
  let data = input.data || new Uint8Array(0);
  const machine = input.machine;
  const imageBase = input.imageBase == null ? DEFAULT_IMAGE_BASE : input.imageBase;
  const textRva = input.textRva == null ? DEFAULT_TEXT_RVA : input.textRva;
  const subsystem = input.subsystem == null ? EFI_APPLICATION_SUBSYSTEM : input.subsystem;
  const characteristics = input.characteristics == null
    ? (IMAGE_FILE_EXECUTABLE_IMAGE | IMAGE_FILE_LARGE_ADDRESS_AWARE)
    : input.characteristics;
  if (machine !== PE_MACHINE.X64 && machine !== PE_MACHINE.ARM64) {
    throw new Error(`buildPe64: unsupported machine 0x${machine.toString(16)}`);
  }
  if (textRva % SECTION_ALIGNMENT !== 0) {
    throw new Error('buildPe64: textRva must be section-aligned');
  }

  const heapBytes = input.heap ? max(0, input.heap.bytes | 0) : 0;
  const dataRva = align(textRva + max(text.length, 1), SECTION_ALIGNMENT);

  // The base-relocation table lives in its own section after .data.
  const relocs = (input.relocations || []).slice();
  if (heapBytes > 0 && input.heap) {
    relocs.push(dataRva + input.heap.metaOff);
    relocs.push(dataRva + input.heap.metaOff + 8);
  }
  if (relocs.length === 0) {
    // Firmware only relocates images that carry a base-relocation directory.
    // The bump arena normally supplies two relocations, but it can be disabled
    // (MSR_ARENA=0) and a program may have no absolute words. Guarantee one
    // DIR64 record by appending a zero pointer to .data and describing it.
    const padded = new Uint8Array(data.length + 8);
    padded.set(data);
    data = padded;
    relocs.push(dataRva + data.length - 8);
  }
  relocs.sort((a, b) => a - b);
  const relocBody = relocs.length ? buildRelocations(relocs, 0) : new Uint8Array(0);
  const dataVirt = align(max(data.length, 8), 8) + heapBytes;
  const relocRva = align(dataRva + max(dataVirt, 1), SECTION_ALIGNMENT);
  const relocVirt = max(relocBody.length, 1);

  const textRawSize = align(text.length, FILE_ALIGNMENT);
  const dataRawSize = align(data.length, FILE_ALIGNMENT);
  const relocRawSize = align(relocBody.length, FILE_ALIGNMENT);

  const optSize = 240;
  const sectionCount = 3;
  const headersEnd = 0x40 + 4 + 20 + optSize + sectionCount * 40;
  const headersSize = align(headersEnd, FILE_ALIGNMENT);
  const textRawPtr = headersSize;
  const dataRawPtr = textRawPtr + textRawSize;
  const relocRawPtr = dataRawPtr + dataRawSize;
  const fileSize = relocRawPtr + relocRawSize;

  const image = new Uint8Array(fileSize);
  const view = image;

  // --- DOS header / stub ------------------------------------------------
  w16(view, 0, 0x5a4d);             // e_magic = 'MZ'
  w16(view, 2, 0x90);               // e_cblp
  w16(view, 4, 0x03);               // e_cp
  w16(view, 8, 0x04);               // e_cparhdr
  w16(view, 0x18, 0x40);            // e_lfarlc
  w32(view, 0x3c, 0x40);            // e_lfanew

  // --- PE signature + COFF file header ----------------------------------
  let o = 0x40;
  view[o++] = 0x50; view[o++] = 0x45; view[o++] = 0; view[o++] = 0; // "PE\0\0"
  w16(view, o, machine); o += 2;
  w16(view, o, sectionCount); o += 2;
  w32(view, o, 0); o += 4;          // TimeDateStamp
  w32(view, o, 0); o += 4;          // PointerToSymbolTable
  w32(view, o, 0); o += 4;          // NumberOfSymbols
  w16(view, o, optSize); o += 2;
  w16(view, o, characteristics); o += 2;

  // --- Optional header (PE32+) ------------------------------------------
  const opt = o;
  w16(view, opt + 0, 0x20b);        // PE32+ magic
  view[opt + 2] = 0;                // linker major
  view[opt + 3] = 0;                // linker minor
  w32(view, opt + 4, textRawSize);                 // SizeOfCode
  w32(view, opt + 8, dataRawSize + relocRawSize);  // SizeOfInitializedData
  w32(view, opt + 12, 0);                          // SizeOfUninitializedData
  w32(view, opt + 16, input.entry >>> 0);          // AddressOfEntryPoint
  w32(view, opt + 20, textRva);                    // BaseOfCode
  w64(view, opt + 24, imageBase);                  // ImageBase
  w32(view, opt + 32, SECTION_ALIGNMENT);
  w32(view, opt + 36, FILE_ALIGNMENT);
  w16(view, opt + 40, 0);                          // OS version
  w16(view, opt + 42, 0);
  w16(view, opt + 44, 0);                          // image version
  w16(view, opt + 46, 0);
  w16(view, opt + 48, 0);                          // subsystem version
  w16(view, opt + 50, 0);
  w32(view, opt + 52, 0);                          // Win32VersionValue
  w32(view, opt + 56, align(relocRva + relocVirt, SECTION_ALIGNMENT)); // SizeOfImage
  w32(view, opt + 60, headersSize);                // SizeOfHeaders
  w32(view, opt + 64, 0);                          // CheckSum (patched below)
  w16(view, opt + 68, subsystem);
  w16(view, opt + 70, 0);                          // DllCharacteristics
  w64(view, opt + 72, input.stackReserve == null ? 0x100000 : input.stackReserve);
  w64(view, opt + 80, input.stackCommit == null ? 0x1000 : input.stackCommit);
  w64(view, opt + 88, input.heapReserve == null ? 0x100000 : input.heapReserve);
  w64(view, opt + 96, input.heapCommit == null ? 0x1000 : input.heapCommit);
  w32(view, opt + 104, 0);                         // LoaderFlags
  w32(view, opt + 108, 16);                        // NumberOfRvaAndSizes
  // Data directories: only the base-relocation table (index 5) is populated.
  const dir = opt + 112;
  if (relocBody.length) {
    w32(view, dir + 5 * 8, relocRva);
    w32(view, dir + 5 * 8 + 4, relocBody.length);
  }
  o = opt + optSize;

  // --- Section table ----------------------------------------------------
  /** @param {string} name @param {number} vsize @param {number} vaddr
   *  @param {number} rawSize @param {number} rawPtr @param {number} attrs */
  const section = (name, vsize, vaddr, rawSize, rawPtr, attrs) => {
    writeName(view, o, name, 8);
    w32(view, o + 8, vsize);
    w32(view, o + 12, vaddr);
    w32(view, o + 16, rawSize);
    w32(view, o + 20, rawPtr);
    w32(view, o + 24, 0);
    w32(view, o + 28, 0);
    w16(view, o + 32, 0);
    w16(view, o + 34, 0);
    w32(view, o + 36, attrs);
    o += 40;
  };
  section('.text', text.length, textRva, textRawSize, textRawPtr, SCN_CODE);
  section('.data', dataVirt, dataRva, dataRawSize, dataRawPtr,
    heapBytes > 0 ? SCN_DATA : SCN_DATA);
  if (relocBody.length) {
    section('.reloc', relocVirt, relocRva, relocRawSize, relocRawPtr, SCN_RELOC);
  } else {
    // Keep a well-formed (empty) third section so the layout is stable.
    section('.reloc', 1, relocRva, 0, relocRawPtr, SCN_RELOC);
  }

  // --- Section payloads -------------------------------------------------
  view.set(text, textRawPtr);
  view.set(data, dataRawPtr);
  if (relocBody.length) view.set(relocBody, relocRawPtr);

  // Patch the bump-arena metadata with absolute image addresses.
  if (heapBytes > 0 && input.heap) {
    const arenaBase = imageBase + dataRva + align(data.length, 8);
    w64(view, dataRawPtr + input.heap.metaOff, arenaBase);
    w64(view, dataRawPtr + input.heap.metaOff + 8, arenaBase + heapBytes);
  }

  // --- Checksum ---------------------------------------------------------
  const sum = peChecksum(view, opt + 64);
  w32(view, opt + 64, sum);
  return view;
}

/**
 * Parse the parts of a PE32+ image the toolchain needs for verification.
 * @param {Uint8Array} image
 * @returns {{
 *   machine: number, sections: Array<{name:string,rva:number,virtualSize:number,
 *     rawPointer:number,rawSize:number,characteristics:number}>,
 *   entry: number, imageBase: number, subsystem: number, sizeOfImage: number,
 *   sizeOfHeaders: number, checksum: number, optionalMagic: number,
 *   relocationRva: number, relocationSize: number,
 * }}
 */
export function parsePe64(image) {
  if (!image || image.length < 0x40) throw new Error('parsePe64: image too small');
  if (r16(image, 0) !== 0x5a4d) throw new Error('parsePe64: missing MZ header');
  const peOff = r32(image, 0x3c);
  if (peOff + 24 > image.length) throw new Error('parsePe64: bad e_lfanew');
  if (image[peOff] !== 0x50 || image[peOff + 1] !== 0x45 ||
      image[peOff + 2] !== 0 || image[peOff + 3] !== 0) {
    throw new Error('parsePe64: missing PE signature');
  }
  const machine = r16(image, peOff + 4);
  const count = r16(image, peOff + 6);
  const optSize = r16(image, peOff + 20);
  const opt = peOff + 24;
  const optionalMagic = r16(image, opt);
  if (optionalMagic !== 0x20b) throw new Error('parsePe64: not a PE32+ image');
  const entry = r32(image, opt + 16);
  const imageBase = r64(image, opt + 24);
  const sizeOfImage = r32(image, opt + 56);
  const sizeOfHeaders = r32(image, opt + 60);
  const checksum = r32(image, opt + 64);
  const subsystem = r16(image, opt + 68);
  const relocRva = r32(image, opt + 112 + 5 * 8);
  const relocSize = r32(image, opt + 112 + 5 * 8 + 4);

  const sections = [];
  let so = opt + optSize;
  for (let i = 0; i < count; i++, so += 40) {
    sections.push({
      name: readName(image, so, 8),
      virtualSize: r32(image, so + 8),
      rva: r32(image, so + 12),
      rawSize: r32(image, so + 16),
      rawPointer: r32(image, so + 20),
      characteristics: r32(image, so + 36),
    });
  }
  return {
    machine, sections, entry, imageBase, subsystem, sizeOfImage, sizeOfHeaders,
    checksum, optionalMagic, relocationRva: relocRva, relocationSize: relocSize,
  };
}

/**
 * Read the base-relocation entries from a PE image.
 * @param {Uint8Array} image
 * @returns {number[]} absolute RVAs of the fixup fields
 */
export function readPeRelocations(image) {
  const pe = parsePe64(image);
  if (!pe.relocationRva || !pe.relocationSize) return [];
  const section = pe.sections.find((s) => s.name === '.reloc');
  if (!section) throw new Error('readPeRelocations: .reloc section missing');
  const start = section.rawPointer;
  const end = start + pe.relocationSize;
  /** @type {number[]} */
  const out = [];
  let o = start;
  while (o + 8 <= end) {
    const page = r32(image, o);
    const blockSize = r32(image, o + 4);
    if (blockSize < 8 || o + blockSize > end) break;
    const entries = (blockSize - 8) >> 1;
    for (let i = 0; i < entries; i++) {
      const e = r16(image, o + 8 + i * 2);
      const type = e >>> 12;
      if (type === IMAGE_REL_BASED_DIR64) out.push(page + (e & 0xfff));
    }
    o += blockSize;
  }
  return out;
}

/**
 * Apply base relocations in place (used by tests and loaders that do not
 * relocate a PE for us). `delta` is the difference between the load address
 * and `parsePe64(image).imageBase`.
 * @param {Uint8Array} image @param {number} delta
 * @returns {Uint8Array} the same buffer
 */
export function relocatePe(image, delta) {
  if (!delta) return image;
  const pe = parsePe64(image);
  const relocs = readPeRelocations(image);
  // Map RVAs back to file offsets through the section table.
  const fileOffset = (rva) => {
    for (const s of pe.sections) {
      if (rva >= s.rva && rva < s.rva + max(s.virtualSize, s.rawSize)) {
        return s.rawPointer + (rva - s.rva);
      }
    }
    throw new Error(`relocatePe: RVA 0x${rva.toString(16)} is not in a section`);
  };
  const d = BigInt(delta);
  for (const rva of relocs) {
    const off = fileOffset(rva);
    const value = BigInt.asUintN(64, BigInt(r64(image, off)) + d);
    w64(image, off, value);
  }
  return image;
}

export default {
  PE_MACHINE, EFI_APPLICATION_SUBSYSTEM, DEFAULT_IMAGE_BASE, DEFAULT_TEXT_RVA,
  BOOT_SERVICES, SYSTEM_TABLE, SIMPLE_TEXT_OUTPUT, MEMORY_TYPE, GUID,
  guidToBytes, guidToString, guidEqual, utf8ToUtf16le, peChecksum,
  buildRelocations, buildPe64, parsePe64, readPeRelocations, relocatePe,
};
