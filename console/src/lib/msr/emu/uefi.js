/**
 * A small UEFI environment for the pure-JS emulator.
 *
 * This is not EDK2: it is the firmware-facing contract the generated PE32+
 * images actually use. The environment owns a paged address space, builds the
 * EFI System Table and Boot Services table, exposes SerialIo / Graphics Output
 * / ConOut protocols at firmware-shaped addresses, and dispatches calls made
 * by the emulated CPU to JavaScript handlers.
 *
 * Protocol layouts match the per-arch `uefi.js` files and `lib/stdlib/uefi.js`:
 *
 *   EFI_SYSTEM_TABLE          ConOut +64, BootServices +96
 *   EFI_BOOT_SERVICES         AllocatePool +64, FreePool +72, Exit +216,
 *                             LocateProtocol +320
 *   EFI_SERIAL_IO_PROTOCOL    Write +40
 *   EFI_GRAPHICS_OUTPUT       Mode +24 (no Revision field in this ABI)
 *   EFI_GRAPHICS_OUTPUT_MODE  Info +8, FrameBufferBase +24
 *   EFI_GRAPHICS_OUTPUT_INFO  width +4, height +8, format +12, stride +32
 *
 * Calls that the environment does not implement fail with an `EmulatorError`
 * naming the service; they never return a fabricated success.
 */

import {
  BOOT_SERVICES,
  EFI_NOT_FOUND,
  EFI_SUCCESS,
  EFI_UNSUPPORTED,
  EFI_INVALID_PARAMETER,
  SYSTEM_TABLE,
  SIMPLE_TEXT_OUTPUT,
  guidToBytes,
} from '../stdlib/uefi.js';
import { LOCATE_SEARCH, OPEN_PROTOCOL } from '../stdlib/uefi-protocols.js';
import { HandleDatabase, UefiStatusError } from '../stdlib/uefi-handle.js';
import { crc32 } from '../stdlib/zlib.js';
import { EmulatorError } from '../errors.js';

/** Synthetic firmware entry points live far above image/stack/heap. */
export const SERVICE_BASE = 0x700000000000;
export const SERVICE_STRIDE = 0x1000;

/** Default UEFI heap and stack placement. */
export const DEFAULT_HEAP_BASE = 0x10000000;
export const DEFAULT_STACK_BASE = 0x80000000;
export const DEFAULT_STACK_SIZE = 1 << 20;
export const DEFAULT_FRAMEBUFFER_BASE = 0x90000000;

const EFI_BUFFER_TOO_SMALL = 0x8000000000000005n;
const EFI_OUT_OF_RESOURCES = 0x8000000000000009n;

const SERIAL_IO_GUID = guidToBytes('bb25cf6f-f1d4-11d2-9a0c-0090273fc1fd');
const GOP_GUID = guidToBytes('9042a9de-23dc-4a38-96fb-7aded080516a');
const CONOUT_GUID = guidToBytes('387477c2-69c7-11d2-8e39-00a0c969723b');

/** @param {Uint8Array} bytes */
function utf8Decode(bytes) {
  if (typeof TextDecoder === 'function') {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
  let out = '';
  for (let i = 0; i < bytes.length;) {
    const b0 = bytes[i++];
    if (b0 < 0x80) out += String.fromCharCode(b0);
    else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (bytes[i++] & 0x3f));
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) |
        (bytes[i++] & 0x3f));
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
      let cp = ((b0 & 0x07) << 18) | ((bytes[i++] & 0x3f) << 12) |
        ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f);
      cp -= 0x10000;
      out += String.fromCharCode(0xd800 | (cp >> 10), 0xdc00 | (cp & 0x3ff));
    } else {
      out += '\ufffd';
    }
  }
  return out;
}

/**
 * The driving side of the emulated firmware.
 */
export class UefiEnvironment {
  /**
   * @param {{
   *   arch: 'x86_64'|'aarch64',
   *   memory: import('./memory.js').Memory,
   *   width?: number, height?: number,
   *   serial?: boolean, gop?: boolean,
   *   heapBase?: number, stackBase?: number, stackSize?: number,
   *   frameBufferBase?: number, imageHandle?: number,
   * }} opts
   */
  constructor(opts) {
    if (opts.arch !== 'x86_64' && opts.arch !== 'aarch64') {
      throw new EmulatorError(`UefiEnvironment: unsupported arch '${opts.arch}'`);
    }
    this.arch = opts.arch;
    this.memory = opts.memory;
    this.width = opts.width ?? 80;
    this.height = opts.height ?? 25;
    this.stride = this.width;
    this.serialEnabled = opts.serial !== false;
    this.gopEnabled = opts.gop !== false;
    this.heapBase = opts.heapBase ?? DEFAULT_HEAP_BASE;
    this.nextAlloc = this.heapBase;
    this.stackBase = opts.stackBase ?? DEFAULT_STACK_BASE;
    this.stackSize = opts.stackSize ?? DEFAULT_STACK_SIZE;
    this.frameBufferBase = opts.frameBufferBase ?? DEFAULT_FRAMEBUFFER_BASE;
    this.imageHandle = opts.imageHandle ?? 0x1000;

    /** @type {Uint8Array[]} */
    this.uartChunks = [];
    this.conOut = '';
    this.stalledMicroseconds = 0n;
    this.monotonicCount = 0n;
    this.exitStatus = null;
    this.halted = false;

    /** @type {Map<number, {name: string, fn: Function}>} */
    this.services = new Map();
    this.serviceCount = 0;

    this._initMemory();
    this._initTables();
  }

  _initMemory() {
    const mem = this.memory;
    mem.map(this.stackBase, this.stackSize);
    const fbBytes = this.width * this.height * 4;
    mem.map(this.frameBufferBase, Math.max(fbBytes, 4));
  }

  /** Bump allocation from the UEFI heap region. */
  alloc(size, align = 16) {
    const n = Math.max(0, Number(size) | 0);
    const a = Math.max(1, align | 0);
    this.nextAlloc = (this.nextAlloc + a - 1) & ~(a - 1);
    const address = this.nextAlloc;
    this.nextAlloc += Math.max(n, 1);
    this.memory.map(address, Math.max(n, 1));
    return address;
  }

  /**
   * Register a synthetic firmware function. The returned address is what the
   * environment writes into protocol/system tables.
   * @param {string} name
   * @param {(env: UefiEnvironment, cpu: any) => bigint|number|void} fn
   */
  addService(name, fn) {
    const address = SERVICE_BASE + this.serviceCount * SERVICE_STRIDE;
    this.serviceCount++;
    this.services.set(address, { name, fn });
    return address;
  }

  /** @param {number} address */
  isService(address) {
    return this.services.has(Number(address));
  }

  /**
   * Dispatch one firmware call. The CPU has already arranged for the return
   * address (call/ret or x30) and exposes UEFI arguments through `cpu.arg(i)`.
   * @param {number} address
   * @param {any} cpu
   */
  invoke(address, cpu) {
    const service = this.services.get(Number(address));
    if (!service) {
      throw new EmulatorError(`call to unknown firmware address 0x${Number(address).toString(16)}`, {
        arch: this.arch, pc: cpu.pc,
      });
    }
    let status;
    try {
      status = service.fn(this, cpu);
    } catch (err) {
      if (err instanceof EmulatorError) throw err;
      throw new EmulatorError(`${service.name} failed: ${err.message}`, {
        arch: this.arch, pc: cpu.pc, service: service.name,
      });
    }
    if (status !== undefined) cpu.setReturn(BigInt.asUintN(64, BigInt(status)));
  }

  /** @param {number} offset @param {string} name @param {Function} fn */
  _bootService(offset, name, fn) {
    return this.addService(`BootServices.${name}`, fn);
  }

  /** Reject a Boot Services slot the emulator does not implement. */
  _unsupportedBoot(offset) {
    const known = BOOT_NAMES.get(offset) || `offset ${offset}`;
    return this.addService(`BootServices.${known}`, () => {
      throw new EmulatorError(`unimplemented Boot Services call: ${known}`);
    });
  }

  _initTables() {
    const mem = this.memory;

    // Image handle is an opaque non-null pointer.
    this.imageHandleAddr = this.alloc(8);
    mem.write64(this.imageHandleAddr, BigInt(this.imageHandle));

    // Graphics Output Protocol.
    this.gop = this.alloc(32);
    this.gopMode = this.alloc(32);
    this.gopInfo = this.alloc(64);
    this._initGop();

    // Serial I/O Protocol.
    this.serial = this.alloc(64);
    this._initSerial();

    // Simple Text Output (ConOut).
    this.conOutProtocol = this.alloc(80);
    this._initConOut();

    // Protocol handle database seeded with the firmware's built-in interfaces.
    this._initHandleDatabase();

    // Boot Services table.
    this.bootServices = this.alloc(400);
    this._initBootServices();

    // Runtime Services table (present but mostly unsupported).
    this.runtimeServices = this.alloc(128);
    for (let off = 0; off < 128; off += 8) {
      const addr = this.addService(`RuntimeServices@${off}`, () => {
        throw new EmulatorError(`unimplemented Runtime Services call at offset ${off}`);
      });
      mem.write64(this.runtimeServices + off, BigInt(addr));
    }

    // System Table.
    this.systemTable = this.alloc(128);
    mem.write64(this.systemTable + SYSTEM_TABLE.ConOut, BigInt(this.conOutProtocol));
    mem.write64(this.systemTable + SYSTEM_TABLE.BootServices, BigInt(this.bootServices));
    mem.write64(this.systemTable + SYSTEM_TABLE.RuntimeServices, BigInt(this.runtimeServices));
    mem.write64(this.systemTable + SYSTEM_TABLE.NumberOfTableEntries, 0n);
    mem.write64(this.systemTable + SYSTEM_TABLE.ConfigurationTable, 0n);
  }

  _initGop() {
    const mem = this.memory;
    if (!this.gopEnabled) {
      mem.write64(this.gop + 24, 0n);
      return;
    }
    mem.write32(this.gop + 0, 0x00010000); // Revision (not read by our runtime)
    mem.write64(this.gop + 24, BigInt(this.gopMode));

    mem.write64(this.gopMode + 8, BigInt(this.gopInfo));
    mem.write64(this.gopMode + 24, BigInt(this.frameBufferBase));
    mem.write64(this.gopMode + 32, BigInt(this.width * this.height * 4));

    mem.write32(this.gopInfo + 0, 0); // Version
    mem.write32(this.gopInfo + 4, this.width);
    mem.write32(this.gopInfo + 8, this.height);
    mem.write32(this.gopInfo + 12, 0); // PixelRedGreenBlueReserved8BitPerColor
    mem.write32(this.gopInfo + 16, 0x000000ff);
    mem.write32(this.gopInfo + 20, 0x0000ff00);
    mem.write32(this.gopInfo + 24, 0x00ff0000);
    mem.write32(this.gopInfo + 28, 0x00000000);
    mem.write32(this.gopInfo + 32, this.stride);
    mem.write32(this.gopInfo + 36, 0); // PixelFormat reserved
  }

  _initSerial() {
    const mem = this.memory;
    if (!this.serialEnabled) return;
    mem.write32(this.serial + 0, 0x00010000); // EFI_SERIAL_IO_PROTOCOL_REVISION
    const write = this.addService('SerialIo.Write', (env, cpu) => {
      const sizePtr = Number(cpu.arg(1));
      const buffer = Number(cpu.arg(2));
      const size = Number(mem.read64(sizePtr));
      if (!Number.isFinite(size) || size < 0 || size > (1 << 24)) {
        return EFI_INVALID_PARAMETER;
      }
      const bytes = mem.readBytes(buffer, size);
      env.uartChunks.push(bytes);
      mem.write64(sizePtr, BigInt(size));
      return EFI_SUCCESS;
    });
    mem.write64(this.serial + 40, BigInt(write));
  }

  _initConOut() {
    const mem = this.memory;
    const output = this.addService('ConOut.OutputString', (env, cpu) => {
      const text = mem.readUtf16z(Number(cpu.arg(1)));
      env.conOut += text;
      return EFI_SUCCESS;
    });
    mem.write64(this.conOutProtocol + SIMPLE_TEXT_OUTPUT.OutputString, BigInt(output));
    // A tiny Mode block is enough for programs that read cursor dimensions.
    this.conOutMode = this.alloc(32);
    mem.write32(this.conOutMode + 0, 80);  // MaxMode
    mem.write32(this.conOutMode + 4, 0);   // Mode
    mem.write32(this.conOutMode + 8, 80);  // Attribute
    mem.write32(this.conOutMode + 12, 25); // CursorColumn
    mem.write32(this.conOutMode + 16, 0);  // CursorRow
    mem.write8(this.conOutMode + 20, 1);   // CursorVisible
    mem.write64(this.conOutProtocol + SIMPLE_TEXT_OUTPUT.Mode, BigInt(this.conOutMode));
  }

  // ------------------------------------------------------- protocol handles

  /**
   * Seed a real `HandleDatabase` with the interfaces this firmware publishes.
   * Firmware handles are addresses; the database treats them as opaque tokens,
   * so a small address map keeps both worlds consistent.
   */
  _initHandleDatabase() {
    this.handles = new HandleDatabase();
    /** @type {Map<number, any>} firmware address -> EfiHandle */
    this.handleAddresses = new Map();
    /** @type {Map<any, number>} EfiHandle -> firmware address */
    this.handleFirmwareAddresses = new Map();
    /** @type {Map<number, number>} registration token -> database key */
    this.notifyRegistrations = new Map();
    /** @type {Map<number, number>} event address -> registration token */
    this.notifyEvents = new Map();
    this.protocolNotifySignaled = new Set();

    // The image handle is the handle the loaded application runs as.
    const imageHandle = this.handles.createHandle();
    this._bindHandle(imageHandle, this.imageHandle);
    this.imageProtocolHandle = imageHandle;

    this.serialHandle = this.serialEnabled ? this._seedHandle(SERIAL_IO_GUID, this.serial) : null;
    this.gopHandle = this.gopEnabled ? this._seedHandle(GOP_GUID, this.gop) : null;
    this.conOutHandle = this._seedHandle(CONOUT_GUID, this.conOutProtocol);
  }

  /** Allocate an opaque, aligned token that survives as a firmware handle. */
  _newHandleToken() {
    const address = this.alloc(8);
    this.memory.write64(address, 0n);
    return address;
  }

  _bindHandle(handle, address) {
    this.handleAddresses.set(address, handle);
    this.handleFirmwareAddresses.set(handle, address);
    return address;
  }

  _seedHandle(guid, iface) {
    const handle = this.handles.createHandle();
    const address = this._newHandleToken();
    this._bindHandle(handle, address);
    this.handles.install(handle, guid, iface);
    return address;
  }

  _handleAt(address) {
    return this.handleAddresses.get(Number(address)) || null;
  }

  _addressOf(handle) {
    const address = this.handleFirmwareAddresses.get(handle);
    if (address === undefined) throw new EmulatorError('handle has no firmware address');
    return address;
  }

  _releaseHandleIfEmpty(handle) {
    if (this.handles.contains(handle)) return;
    const address = this.handleFirmwareAddresses.get(handle);
    if (address !== undefined) this.handleAddresses.delete(address);
    this.handleFirmwareAddresses.delete(handle);
  }

  _readGuid(address) {
    return this.memory.readBytes(Number(address), 16);
  }

  /** Turn a database status error into an EFI_STATUS; rethrow our own bugs. */
  _statusFrom(error) {
    if (error instanceof UefiStatusError) return error.status;
    throw error;
  }

  /** Read a NULL-terminated (GUID, Interface) list starting at `arg`. */
  _readProtocolPairs(cpu, startIndex) {
    const pairs = [];
    for (let i = startIndex; pairs.length < 256; i += 2) {
      const guidAddress = Number(cpu.arg(i));
      if (guidAddress === 0) return pairs;
      pairs.push({
        guid: this._readGuid(guidAddress),
        interface: Number(cpu.arg(i + 1)),
      });
    }
    throw new EmulatorError('protocol interface list is not NULL-terminated');
  }

  /** Firmware addresses for the handles a Locate search selects, or null. */
  _locateAddresses(searchType, guidAddress, searchKey) {
    if (searchType === LOCATE_SEARCH.ALL_HANDLES) {
      return [...this.handleFirmwareAddresses.values()];
    }
    if (searchType === LOCATE_SEARCH.BY_PROTOCOL) {
      if (guidAddress === 0) return null;
      const handles = this.handles.locateHandle(
        LOCATE_SEARCH.BY_PROTOCOL, this._readGuid(guidAddress),
      );
      return handles.map((handle) => this._addressOf(handle));
    }
    if (searchType === LOCATE_SEARCH.BY_REGISTER_NOTIFY) {
      const key = this.notifyRegistrations.get(Number(searchKey));
      if (key === undefined) return null;
      const handles = this.handles.locateHandle(LOCATE_SEARCH.BY_REGISTER_NOTIFY, key);
      return handles.map((handle) => this._addressOf(handle));
    }
    return null;
  }

  _handleProtocol(cpu) {
    const mem = this.memory;
    const handle = this._handleAt(cpu.arg(0));
    const out = Number(cpu.arg(2));
    if (!handle || Number(cpu.arg(1)) === 0) return EFI_INVALID_PARAMETER;
    const iface = this.handles.handleProtocol(handle, this._readGuid(cpu.arg(1)));
    if (iface === null) {
      if (out !== 0) mem.write64(out, 0n);
      return EFI_NOT_FOUND;
    }
    if (out !== 0) mem.write64(out, BigInt(iface));
    return EFI_SUCCESS;
  }

  _locateProtocol(cpu) {
    const mem = this.memory;
    const guidAddress = Number(cpu.arg(0));
    const registration = Number(cpu.arg(1));
    const out = Number(cpu.arg(2));
    if (guidAddress === 0) return EFI_INVALID_PARAMETER;
    const guid = this._readGuid(guidAddress);
    let handles;
    if (registration !== 0) {
      const key = this.notifyRegistrations.get(registration);
      if (key === undefined) return EFI_INVALID_PARAMETER;
      handles = this.handles.locateHandle(LOCATE_SEARCH.BY_REGISTER_NOTIFY, key);
    } else {
      handles = this.handles.locateHandle(LOCATE_SEARCH.BY_PROTOCOL, guid);
    }
    if (handles.length === 0) {
      if (out !== 0) mem.write64(out, 0n);
      return EFI_NOT_FOUND;
    }
    const iface = this.handles.handleProtocol(handles[0], guid);
    if (iface === null) return EFI_NOT_FOUND;
    if (out !== 0) mem.write64(out, BigInt(iface));
    return EFI_SUCCESS;
  }

  _installProtocolInterface(cpu) {
    const mem = this.memory;
    const handlePtr = Number(cpu.arg(0));
    const guidAddress = Number(cpu.arg(1));
    const interfaceType = Number(cpu.arg(2));
    const iface = Number(cpu.arg(3));
    if (handlePtr === 0 || guidAddress === 0 || interfaceType !== 0) {
      return EFI_INVALID_PARAMETER;
    }
    const guid = this._readGuid(guidAddress);
    const existing = Number(mem.read64(handlePtr));
    let handle = existing === 0 ? null : this._handleAt(existing);
    if (existing !== 0 && handle === null) return EFI_INVALID_PARAMETER;

    const created = handle === null;
    let address = existing;
    try {
      if (created) {
        handle = this.handles.createHandle();
        address = this._newHandleToken();
        this._bindHandle(handle, address);
      }
      this.handles.install(handle, guid, iface);
      mem.write64(handlePtr, BigInt(address));
      return EFI_SUCCESS;
    } catch (err) {
      if (created) {
        try { this.handles.destroyHandle(handle); } catch { /* nothing installed */ }
        this.handleAddresses.delete(address);
        this.handleFirmwareAddresses.delete(handle);
      }
      return this._statusFrom(err);
    }
  }

  _reinstallProtocolInterface(cpu) {
    const handle = this._handleAt(cpu.arg(0));
    const guidAddress = Number(cpu.arg(1));
    if (!handle || guidAddress === 0) return EFI_INVALID_PARAMETER;
    try {
      this.handles.reinstall(
        handle,
        this._readGuid(guidAddress),
        Number(cpu.arg(2)),
        Number(cpu.arg(3)),
      );
      return EFI_SUCCESS;
    } catch (err) {
      return this._statusFrom(err);
    }
  }

  _uninstallProtocolInterface(cpu) {
    const handle = this._handleAt(cpu.arg(0));
    const guidAddress = Number(cpu.arg(1));
    if (!handle || guidAddress === 0) return EFI_INVALID_PARAMETER;
    try {
      this.handles.uninstall(handle, this._readGuid(guidAddress), Number(cpu.arg(2)));
      this._releaseHandleIfEmpty(handle);
      return EFI_SUCCESS;
    } catch (err) {
      return this._statusFrom(err);
    }
  }

  _registerProtocolNotify(cpu) {
    const mem = this.memory;
    const guidAddress = Number(cpu.arg(0));
    const event = Number(cpu.arg(1));
    const registrationPtr = Number(cpu.arg(2));
    if (guidAddress === 0 || event === 0 || registrationPtr === 0) {
      return EFI_INVALID_PARAMETER;
    }
    const token = this._newHandleToken();
    const key = this.handles.registerProtocolNotify(
      this._readGuid(guidAddress),
      () => this.protocolNotifySignaled.add(event),
    );
    this.notifyRegistrations.set(token, key);
    this.notifyEvents.set(event, token);
    mem.write64(registrationPtr, BigInt(token));
    return EFI_SUCCESS;
  }

  _locateHandle(cpu) {
    const mem = this.memory;
    const sizePtr = Number(cpu.arg(3));
    const bufferPtr = Number(cpu.arg(4));
    if (sizePtr === 0) return EFI_INVALID_PARAMETER;
    const addresses = this._locateAddresses(
      Number(cpu.arg(0)), Number(cpu.arg(1)), Number(cpu.arg(2)),
    );
    if (addresses === null) return EFI_INVALID_PARAMETER;
    const needed = addresses.length * 8;
    const capacity = Number(mem.read64(sizePtr));
    if (bufferPtr === 0 || capacity < needed) {
      mem.write64(sizePtr, BigInt(needed));
      return addresses.length === 0 ? EFI_NOT_FOUND : EFI_BUFFER_TOO_SMALL;
    }
    for (let i = 0; i < addresses.length; i++) {
      mem.write64(bufferPtr + i * 8, BigInt(addresses[i]));
    }
    mem.write64(sizePtr, BigInt(needed));
    return addresses.length === 0 ? EFI_NOT_FOUND : EFI_SUCCESS;
  }

  _locateHandleBuffer(cpu) {
    const mem = this.memory;
    const countPtr = Number(cpu.arg(3));
    const bufferPtr = Number(cpu.arg(4));
    if (countPtr === 0 || bufferPtr === 0) return EFI_INVALID_PARAMETER;
    const addresses = this._locateAddresses(
      Number(cpu.arg(0)), Number(cpu.arg(1)), Number(cpu.arg(2)),
    );
    if (addresses === null) return EFI_INVALID_PARAMETER;
    if (addresses.length === 0) {
      mem.write64(countPtr, 0n);
      mem.write64(bufferPtr, 0n);
      return EFI_NOT_FOUND;
    }
    const storage = this.alloc(addresses.length * 8, 8);
    for (let i = 0; i < addresses.length; i++) {
      mem.write64(storage + i * 8, BigInt(addresses[i]));
    }
    mem.write64(bufferPtr, BigInt(storage));
    mem.write64(countPtr, BigInt(addresses.length));
    return EFI_SUCCESS;
  }

  _protocolsPerHandle(cpu) {
    const mem = this.memory;
    const handle = this._handleAt(cpu.arg(0));
    const bufferPtr = Number(cpu.arg(1));
    const countPtr = Number(cpu.arg(2));
    if (!handle || bufferPtr === 0 || countPtr === 0) return EFI_INVALID_PARAMETER;
    const guids = this.handles.protocolsPerHandle(handle);
    if (guids.length === 0) {
      mem.write64(bufferPtr, 0n);
      mem.write64(countPtr, 0n);
      return EFI_SUCCESS;
    }
    const storage = this.alloc(guids.length * 16, 8);
    for (let i = 0; i < guids.length; i++) {
      mem.writeBytes(storage + i * 16, guidToBytes(guids[i]));
    }
    mem.write64(bufferPtr, BigInt(storage));
    mem.write64(countPtr, BigInt(guids.length));
    return EFI_SUCCESS;
  }

  _openProtocol(cpu) {
    const mem = this.memory;
    const handle = this._handleAt(cpu.arg(0));
    const guidAddress = Number(cpu.arg(1));
    const out = Number(cpu.arg(2));
    if (!handle || guidAddress === 0 || out === 0) return EFI_INVALID_PARAMETER;
    const agent = Number(cpu.arg(3));
    const controller = Number(cpu.arg(4));
    const attributes = Number(cpu.arg(5));
    try {
      const iface = this.handles.openProtocol(handle, this._readGuid(guidAddress), {
        agent: agent === 0 ? null : agent,
        controller: controller === 0 ? null : controller,
        attributes,
      });
      if (!(attributes & OPEN_PROTOCOL.TEST_PROTOCOL)) {
        mem.write64(out, BigInt(iface));
      }
      return EFI_SUCCESS;
    } catch (err) {
      mem.write64(out, 0n);
      return this._statusFrom(err);
    }
  }

  _closeProtocol(cpu) {
    const handle = this._handleAt(cpu.arg(0));
    const guidAddress = Number(cpu.arg(1));
    if (!handle || guidAddress === 0) return EFI_INVALID_PARAMETER;
    const agent = Number(cpu.arg(2));
    const controller = Number(cpu.arg(3));
    try {
      this.handles.closeProtocol(handle, this._readGuid(guidAddress), {
        agent: agent === 0 ? null : agent,
        controller: controller === 0 ? null : controller,
      });
      return EFI_SUCCESS;
    } catch (err) {
      return this._statusFrom(err);
    }
  }

  _openProtocolInformation(cpu) {
    const mem = this.memory;
    const handle = this._handleAt(cpu.arg(0));
    const guidAddress = Number(cpu.arg(1));
    const bufferPtr = Number(cpu.arg(2));
    const countPtr = Number(cpu.arg(3));
    if (!handle || guidAddress === 0 || bufferPtr === 0 || countPtr === 0) {
      return EFI_INVALID_PARAMETER;
    }
    let entries;
    try {
      entries = this.handles.openProtocolInformation(handle, this._readGuid(guidAddress));
    } catch (err) {
      return this._statusFrom(err);
    }
    if (entries.length === 0) {
      mem.write64(bufferPtr, 0n);
      mem.write64(countPtr, 0n);
      return EFI_SUCCESS;
    }
    const storage = this.alloc(entries.length * 24, 8);
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const base = storage + i * 24;
      mem.write64(base + 0, BigInt(typeof entry.agent === 'number' ? entry.agent : 0));
      mem.write64(base + 8, BigInt(typeof entry.controller === 'number' ? entry.controller : 0));
      mem.write32(base + 16, entry.attributes >>> 0);
      mem.write32(base + 20, entry.openCount >>> 0);
    }
    mem.write64(bufferPtr, BigInt(storage));
    mem.write64(countPtr, BigInt(entries.length));
    return EFI_SUCCESS;
  }

  _installMultipleProtocolInterfaces(cpu) {
    const mem = this.memory;
    const handlePtr = Number(cpu.arg(0));
    if (handlePtr === 0) return EFI_INVALID_PARAMETER;
    const pairs = this._readProtocolPairs(cpu, 1);
    if (pairs.length === 0) return EFI_INVALID_PARAMETER;

    const existing = Number(mem.read64(handlePtr));
    let handle = existing === 0 ? null : this._handleAt(existing);
    if (existing !== 0 && handle === null) return EFI_INVALID_PARAMETER;

    const created = handle === null;
    let address = existing;
    try {
      if (created) {
        handle = this.handles.createHandle();
        address = this._newHandleToken();
        this._bindHandle(handle, address);
      }
      this.handles.installMultiple(handle, pairs);
      mem.write64(handlePtr, BigInt(address));
      return EFI_SUCCESS;
    } catch (err) {
      if (created) {
        try { this.handles.destroyHandle(handle); } catch { /* rolled back */ }
        this.handleAddresses.delete(address);
        this.handleFirmwareAddresses.delete(handle);
      }
      return this._statusFrom(err);
    }
  }

  _uninstallMultipleProtocolInterfaces(cpu) {
    const handle = this._handleAt(cpu.arg(0));
    if (!handle) return EFI_INVALID_PARAMETER;
    const pairs = this._readProtocolPairs(cpu, 1);
    if (pairs.length === 0) return EFI_INVALID_PARAMETER;
    const removed = [];
    try {
      for (const pair of pairs) {
        this.handles.uninstall(handle, pair.guid, pair.interface);
        removed.push(pair);
      }
      this._releaseHandleIfEmpty(handle);
      return EFI_SUCCESS;
    } catch (err) {
      for (const pair of removed.reverse()) {
        this.handles.install(handle, pair.guid, pair.interface);
      }
      return this._statusFrom(err);
    }
  }

  _initBootServices() {
    const mem = this.memory;
    const supported = new Map([
      [BOOT_SERVICES.RaiseTPL, this._bootService(BOOT_SERVICES.RaiseTPL, 'RaiseTPL',
        () => 0n)],
      [BOOT_SERVICES.RestoreTPL, this._bootService(BOOT_SERVICES.RestoreTPL, 'RestoreTPL',
        () => 0n)],
      [BOOT_SERVICES.AllocatePages, this._bootService(BOOT_SERVICES.AllocatePages, 'AllocatePages',
        (env, cpu) => this._allocatePages(cpu))],
      [BOOT_SERVICES.FreePages, this._bootService(BOOT_SERVICES.FreePages, 'FreePages',
        () => EFI_SUCCESS)],
      [BOOT_SERVICES.GetMemoryMap, this._bootService(BOOT_SERVICES.GetMemoryMap, 'GetMemoryMap',
        (env, cpu) => this._getMemoryMap(cpu))],
      [BOOT_SERVICES.AllocatePool, this._bootService(BOOT_SERVICES.AllocatePool, 'AllocatePool',
        (env, cpu) => {
          const size = Number(cpu.arg(1));
          if (!Number.isFinite(size) || size < 0 || size > (1 << 30)) {
            return EFI_OUT_OF_RESOURCES;
          }
          const ptr = this.alloc(size);
          mem.write64(Number(cpu.arg(2)), BigInt(ptr));
          return EFI_SUCCESS;
        })],
      [BOOT_SERVICES.FreePool, this._bootService(BOOT_SERVICES.FreePool, 'FreePool',
        () => EFI_SUCCESS)],
      [BOOT_SERVICES.HandleProtocol, this._bootService(BOOT_SERVICES.HandleProtocol, 'HandleProtocol',
        (env, cpu) => this._handleProtocol(cpu))],
      [BOOT_SERVICES.LocateProtocol, this._bootService(BOOT_SERVICES.LocateProtocol, 'LocateProtocol',
        (env, cpu) => this._locateProtocol(cpu))],
      [BOOT_SERVICES.Exit, this._bootService(BOOT_SERVICES.Exit, 'Exit',
        (env, cpu) => this._exit(cpu))],
      [BOOT_SERVICES.Stall, this._bootService(BOOT_SERVICES.Stall, 'Stall',
        (env, cpu) => {
          this.stalledMicroseconds += cpu.arg(0);
          return EFI_SUCCESS;
        })],
      [BOOT_SERVICES.GetNextMonotonicCount,
        this._bootService(BOOT_SERVICES.GetNextMonotonicCount, 'GetNextMonotonicCount',
          (env, cpu) => {
            this.monotonicCount += 1n;
            mem.write64(Number(cpu.arg(0)), this.monotonicCount);
            return EFI_SUCCESS;
          })],
      [BOOT_SERVICES.CalculateCrc32, this._bootService(BOOT_SERVICES.CalculateCrc32, 'CalculateCrc32',
        (env, cpu) => {
          const data = Number(cpu.arg(0));
          const size = Number(cpu.arg(1));
          const out = Number(cpu.arg(2));
          const bytes = mem.readBytes(data, size);
          mem.write32(out, crc32(bytes));
          return EFI_SUCCESS;
        })],
      [BOOT_SERVICES.CopyMem, this._bootService(BOOT_SERVICES.CopyMem, 'CopyMem',
        (env, cpu) => {
          mem.copy(Number(cpu.arg(0)), Number(cpu.arg(1)), Number(cpu.arg(2)));
          return EFI_SUCCESS;
        })],
      [BOOT_SERVICES.SetMem, this._bootService(BOOT_SERVICES.SetMem, 'SetMem',
        (env, cpu) => {
          mem.fill(Number(cpu.arg(0)), Number(cpu.arg(1)), Number(cpu.arg(2)));
          return EFI_SUCCESS;
        })],
      [BOOT_SERVICES.ExitBootServices,
        this._bootService(BOOT_SERVICES.ExitBootServices, 'ExitBootServices',
          () => EFI_SUCCESS)],
      [BOOT_SERVICES.SetWatchdogTimer,
        this._bootService(BOOT_SERVICES.SetWatchdogTimer, 'SetWatchdogTimer',
          () => EFI_SUCCESS)],
      [BOOT_SERVICES.InstallProtocolInterface,
        this._bootService(BOOT_SERVICES.InstallProtocolInterface, 'InstallProtocolInterface',
          (env, cpu) => this._installProtocolInterface(cpu))],
      [BOOT_SERVICES.ReinstallProtocolInterface,
        this._bootService(BOOT_SERVICES.ReinstallProtocolInterface, 'ReinstallProtocolInterface',
          (env, cpu) => this._reinstallProtocolInterface(cpu))],
      [BOOT_SERVICES.UninstallProtocolInterface,
        this._bootService(BOOT_SERVICES.UninstallProtocolInterface, 'UninstallProtocolInterface',
          (env, cpu) => this._uninstallProtocolInterface(cpu))],
      [BOOT_SERVICES.RegisterProtocolNotify,
        this._bootService(BOOT_SERVICES.RegisterProtocolNotify, 'RegisterProtocolNotify',
          (env, cpu) => this._registerProtocolNotify(cpu))],
      [BOOT_SERVICES.LocateHandle, this._bootService(BOOT_SERVICES.LocateHandle, 'LocateHandle',
        (env, cpu) => this._locateHandle(cpu))],
      [BOOT_SERVICES.LocateDevicePath,
        this._bootService(BOOT_SERVICES.LocateDevicePath, 'LocateDevicePath',
          () => EFI_UNSUPPORTED)],
      [BOOT_SERVICES.InstallConfigurationTable,
        this._bootService(BOOT_SERVICES.InstallConfigurationTable, 'InstallConfigurationTable',
          () => EFI_UNSUPPORTED)],
      [BOOT_SERVICES.LoadImage, this._bootService(BOOT_SERVICES.LoadImage, 'LoadImage',
        () => EFI_UNSUPPORTED)],
      [BOOT_SERVICES.StartImage, this._bootService(BOOT_SERVICES.StartImage, 'StartImage',
        () => EFI_UNSUPPORTED)],
      [BOOT_SERVICES.UnloadImage, this._bootService(BOOT_SERVICES.UnloadImage, 'UnloadImage',
        () => EFI_UNSUPPORTED)],
      [BOOT_SERVICES.ConnectController,
        this._bootService(BOOT_SERVICES.ConnectController, 'ConnectController',
          () => EFI_UNSUPPORTED)],
      [BOOT_SERVICES.DisconnectController,
        this._bootService(BOOT_SERVICES.DisconnectController, 'DisconnectController',
          () => EFI_UNSUPPORTED)],
      [BOOT_SERVICES.OpenProtocol, this._bootService(BOOT_SERVICES.OpenProtocol, 'OpenProtocol',
        (env, cpu) => this._openProtocol(cpu))],
      [BOOT_SERVICES.CloseProtocol, this._bootService(BOOT_SERVICES.CloseProtocol, 'CloseProtocol',
        (env, cpu) => this._closeProtocol(cpu))],
      [BOOT_SERVICES.OpenProtocolInformation,
        this._bootService(BOOT_SERVICES.OpenProtocolInformation, 'OpenProtocolInformation',
          (env, cpu) => this._openProtocolInformation(cpu))],
      [BOOT_SERVICES.ProtocolsPerHandle,
        this._bootService(BOOT_SERVICES.ProtocolsPerHandle, 'ProtocolsPerHandle',
          (env, cpu) => this._protocolsPerHandle(cpu))],
      [BOOT_SERVICES.LocateHandleBuffer,
        this._bootService(BOOT_SERVICES.LocateHandleBuffer, 'LocateHandleBuffer',
          (env, cpu) => this._locateHandleBuffer(cpu))],
      [BOOT_SERVICES.InstallMultipleProtocolInterfaces,
        this._bootService(BOOT_SERVICES.InstallMultipleProtocolInterfaces,
          'InstallMultipleProtocolInterfaces',
          (env, cpu) => this._installMultipleProtocolInterfaces(cpu))],
      [BOOT_SERVICES.UninstallMultipleProtocolInterfaces,
        this._bootService(BOOT_SERVICES.UninstallMultipleProtocolInterfaces,
          'UninstallMultipleProtocolInterfaces',
          (env, cpu) => this._uninstallMultipleProtocolInterfaces(cpu))],
    ]);
    for (let off = 0; off <= BOOT_SERVICES.CreateEventEx; off += 8) {
      const address = supported.get(off) ?? this._unsupportedBoot(off);
      mem.write64(this.bootServices + off, BigInt(address));
    }
  }

  _allocatePages(cpu) {
    const pages = Number(cpu.arg(2));
    if (!Number.isFinite(pages) || pages <= 0 || pages > (1 << 20)) {
      return EFI_OUT_OF_RESOURCES;
    }
    const ptr = this.alloc(pages * 4096, 4096);
    this.memory.write64(Number(cpu.arg(3)), BigInt(ptr));
    return EFI_SUCCESS;
  }

  _getMemoryMap(cpu) {
    const sizePtr = Number(cpu.arg(0));
    const map = Number(cpu.arg(1));
    const keyPtr = Number(cpu.arg(2));
    const descSizePtr = Number(cpu.arg(3));
    const descVersionPtr = Number(cpu.arg(4));
    const descriptor = 40;
    const capacity = Number(this.memory.read64(sizePtr));
    if (capacity < descriptor) {
      this.memory.write64(sizePtr, BigInt(descriptor));
      return EFI_BUFFER_TOO_SMALL;
    }
    this.memory.write32(map + 0, 7);                  // EfiConventionalMemory
    this.memory.write64(map + 8, 0n);                 // PhysicalStart
    this.memory.write64(map + 16, 0n);                // VirtualStart
    this.memory.write64(map + 24, 0n);                // NumberOfPages
    this.memory.write64(map + 32, 0n);                // Attribute
    this.memory.write64(sizePtr, BigInt(descriptor));
    this.memory.write64(keyPtr, 1n);
    this.memory.write64(descSizePtr, BigInt(descriptor));
    this.memory.write32(descVersionPtr, 1);
    return EFI_SUCCESS;
  }

  /** @param {Uint8Array} guid */
  protocolForGuid(guid) {
    const handles = this.handles.locateHandle(LOCATE_SEARCH.BY_PROTOCOL, guid);
    if (handles.length === 0) return null;
    return this.handles.handleProtocol(handles[0], guid);
  }

  _exit(cpu) {
    const status = cpu.arg(1);
    this.exitStatus = Number(BigInt.asIntN(64, status));
    this.halted = true;
    cpu.halt(status);
    return status;
  }

  /** Everything written through EFI_SERIAL_IO_PROTOCOL. */
  get uart() {
    const total = this.uartChunks.reduce((n, b) => n + b.length, 0);
    const bytes = new Uint8Array(total);
    let o = 0;
    for (const chunk of this.uartChunks) {
      bytes.set(chunk, o);
      o += chunk.length;
    }
    return utf8Decode(bytes);
  }

  get uartBytes() {
    const total = this.uartChunks.reduce((n, b) => n + b.length, 0);
    const bytes = new Uint8Array(total);
    let o = 0;
    for (const chunk of this.uartChunks) {
      bytes.set(chunk, o);
      o += chunk.length;
    }
    return bytes;
  }

  /** Read one GOP pixel as RGBA, converting the native 32-bit word. */
  pixel(x, y) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) {
      throw new EmulatorError(`pixel (${x},${y}) is outside the framebuffer`);
    }
    const address = this.frameBufferBase + (y * this.stride + x) * 4;
    const word = this.memory.read32(address);
    return [
      word & 0xff,
      (word >>> 8) & 0xff,
      (word >>> 16) & 0xff,
      255,
    ];
  }

  /** Read the raw 32-bit framebuffer word at one pixel. */
  pixelWord(x, y) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) {
      throw new EmulatorError(`pixel (${x},${y}) is outside the framebuffer`);
    }
    return this.memory.read32(this.frameBufferBase + (y * this.stride + x) * 4);
  }

  /** Whole framebuffer as RGBA bytes (a fresh copy). */
  framebufferRGBA() {
    const out = new Uint8Array(this.width * this.height * 4);
    for (let y = 0; y < this.height; y++) {
      for (let x = 0; x < this.width; x++) {
        const p = this.pixel(x, y);
        const o = (y * this.width + x) * 4;
        out[o] = p[0];
        out[o + 1] = p[1];
        out[o + 2] = p[2];
        out[o + 3] = p[3];
      }
    }
    return out;
  }
}

/** Names used only to make unimplemented-slot diagnostics readable. */
const BOOT_NAMES = new Map(Object.entries(BOOT_SERVICES).map(([k, v]) => [v, k]));
