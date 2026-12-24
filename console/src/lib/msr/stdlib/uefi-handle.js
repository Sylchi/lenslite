/**
 * A portable UEFI handle database (UEFI 2.11 §7.3).
 *
 * A handle is an opaque token that owns a set of `{ GUID, interface }` pairs.
 * Everything else in UEFI — devices, drivers, the network stack — is built by
 * installing protocols on handles and looking them up again. This module is the
 * in-memory implementation of that contract, independent of any OS filesystem,
 * process model or syscall interface.
 *
 * Semantics that matter and are enforced here:
 *
 *   - installing the same GUID twice on one handle fails with EFI_ALREADY_STARTED;
 *   - a protocol that is open cannot be uninstalled out from under its agents;
 *   - `OpenProtocol` records `{agent, controller, attributes}` and `CloseProtocol`
 *     removes it (§7.3.9/§7.3.10);
 *   - `TEST_PROTOCOL` only asks whether the interface exists and is not tracked;
 *   - `EXCLUSIVE` and `BY_DRIVER` opens are mutually checked;
 *   - `RegisterProtocolNotify` sees protocols installed after registration.
 *
 * Errors are thrown as `UefiStatusError`, carrying both the EFI_STATUS value and
 * its canonical name, so a caller never mistakes a failure for an empty result.
 */

import {
  LOCATE_SEARCH,
  OPEN_PROTOCOL,
  STATUS,
  canonicalGuid,
  getProtocol,
  statusName,
} from './uefi-protocols.js';

/** Error carrying an `EFI_STATUS` value. */
export class UefiStatusError extends Error {
  /**
   * @param {string} message
   * @param {bigint} [status]
   */
  constructor(message, status = STATUS.EFI_DEVICE_ERROR) {
    super(`${message} (${statusName(status)})`);
    this.name = 'UefiStatusError';
    this.status = status;
    this.statusName = statusName(status);
  }
}

let nextHandleId = 1;

/** An opaque device handle. Identity is the object, not its numeric id. */
export class EfiHandle {
  constructor(id = nextHandleId++) {
    this.id = id;
  }

  toString() {
    return `EFI_HANDLE(${this.id})`;
  }
}

/** @param {number|string} searchType @returns {number} */
function searchTypeOf(searchType) {
  if (searchType === undefined || searchType === null) return LOCATE_SEARCH.BY_PROTOCOL;
  if (typeof searchType === 'number') return searchType;
  if (searchType === 'all') return LOCATE_SEARCH.ALL_HANDLES;
  if (searchType === 'byProtocol' || searchType === 'protocol') return LOCATE_SEARCH.BY_PROTOCOL;
  if (searchType === 'byRegisterNotify') return LOCATE_SEARCH.BY_REGISTER_NOTIFY;
  throw new TypeError(`unknown locate search type: ${searchType}`);
}

/** @param {any} handle @returns {EfiHandle} */
function handleOf(handle) {
  if (handle instanceof EfiHandle) return handle;
  if (handle && typeof handle === 'object' && Number.isInteger(handle.id)) return handle;
  throw new TypeError('expected an EfiHandle');
}

/**
 * Accept either a canonical GUID or a protocol macro name (`EFI_..._PROTOCOL`).
 * @param {string|Uint8Array} guid
 * @returns {string}
 */
function guidKey(guid) {
  if (typeof guid === 'string' && guid.startsWith('EFI_')) {
    const def = getProtocol(guid);
    if (!def) throw new UefiStatusError(`unknown UEFI protocol ${guid}`, STATUS.EFI_INVALID_PARAMETER);
    if (!def.guid) throw new UefiStatusError(`protocol ${guid} has no GUID`, STATUS.EFI_UNSUPPORTED);
    return def.guid;
  }
  return canonicalGuid(guid);
}

export class HandleDatabase {
  constructor() {
    /** @type {Map<number, {handle: EfiHandle, protocols: Map<string, object>}>} */
    this._handles = new Map();
    /** @type {Map<number, {guid: string, event: any, seen: Set<number>}>} */
    this._notifications = new Map();
    this._nextNotify = 1;
    /** @type {Map<number, any[]>} */
    this._connections = new Map();
  }

  get size() {
    return this._handles.size;
  }

  /** True when the handle is still registered. */
  contains(handle) {
    return this._handles.has(handleOf(handle).id);
  }

  /** Create and register an empty handle. */
  createHandle() {
    const handle = new EfiHandle();
    this._handles.set(handle.id, { handle, protocols: new Map() });
    return handle;
  }

  /** Remove an empty handle. Throws if it still owns protocols. */
  destroyHandle(handle) {
    const record = this._requireHandle(handle);
    if (record.protocols.size !== 0) {
      throw new UefiStatusError(
        `handle ${handle} still owns protocols`,
        STATUS.EFI_ACCESS_DENIED,
      );
    }
    this._handles.delete(record.handle.id);
  }

  /** @param {EfiHandle} handle */
  _requireHandle(handle) {
    const record = this._handles.get(handleOf(handle).id);
    if (!record) throw new UefiStatusError(`handle ${handle} is not in the database`, STATUS.EFI_INVALID_PARAMETER);
    return record;
  }

  /** @param {EfiHandle} handle @param {string} guid */
  _requireProtocol(handle, guid) {
    const record = this._requireHandle(handle);
    const key = guidKey(guid);
    const entry = record.protocols.get(key);
    if (!entry) {
      throw new UefiStatusError(`handle ${handle} has no ${key}`, STATUS.EFI_NOT_FOUND);
    }
    return entry;
  }

  /**
   * Install a protocol interface on a handle.
   * @param {EfiHandle|null} handle null creates a new handle
   * @param {string|Uint8Array} guid
   * @param {any} iface interface pointer / implementation object
   * @returns {EfiHandle}
   */
  install(handle, guid, iface) {
    const target = handle == null ? this.createHandle() : handleOf(handle);
    const record = this._requireHandle(target);
    const key = guidKey(guid);
    if (record.protocols.has(key)) {
      throw new UefiStatusError(
        `protocol ${key} is already installed on ${target}`,
        STATUS.EFI_ALREADY_STARTED,
      );
    }
    record.protocols.set(key, { guid: key, interface: iface, opens: [] });
    this._signal(key, target);
    return target;
  }

  /** Install several `{guid, interface}` pairs, rolling back on failure. */
  installMultiple(handle, entries) {
    const target = handle == null ? this.createHandle() : handleOf(handle);
    const installed = [];
    try {
      for (const entry of entries) {
        this.install(target, entry.guid, entry.interface);
        installed.push(entry.guid);
      }
    } catch (err) {
      for (const guid of installed.reverse()) this._forceUninstall(target, guid);
      throw err;
    }
    return target;
  }

  /**
   * Remove a protocol interface. Fails with EFI_ACCESS_DENIED while another
   * agent holds it open. `agent` may identify the caller so that its own open
   * reference does not block removal.
   * @param {EfiHandle} handle
   * @param {string|Uint8Array} guid
   * @param {any} [iface]
   * @param {{agent?: any}} [options]
   */
  uninstall(handle, guid, iface, options = {}) {
    const target = handleOf(handle);
    const entry = this._requireProtocol(target, guid);
    if (iface !== undefined && iface !== null && entry.interface !== iface) {
      throw new UefiStatusError('interface pointer does not match', STATUS.EFI_INVALID_PARAMETER);
    }
    const agent = options.agent === undefined ? undefined : options.agent;
    const foreign = entry.opens.filter((open) => agent === undefined || open.agent !== agent);
    if (foreign.length > 0) {
      throw new UefiStatusError(
        `protocol ${entry.guid} is open by another agent`,
        STATUS.EFI_ACCESS_DENIED,
      );
    }
    this._forceUninstall(target, entry.guid);
  }

  /** @param {EfiHandle} handle @param {string} guid */
  _forceUninstall(handle, guid) {
    const record = this._requireHandle(handle);
    record.protocols.delete(guidKey(guid));
    if (record.protocols.size === 0) this._handles.delete(record.handle.id);
  }

  /**
   * Replace an interface implementation without changing the GUID.
   * @param {EfiHandle} handle
   * @param {string|Uint8Array} guid
   * @param {any} oldInterface
   * @param {any} newInterface
   */
  reinstall(handle, guid, oldInterface, newInterface) {
    const entry = this._requireProtocol(handle, guid);
    if (entry.interface !== oldInterface) {
      throw new UefiStatusError('old interface pointer does not match', STATUS.EFI_INVALID_PARAMETER);
    }
    if (entry.opens.length > 0) {
      throw new UefiStatusError(
        `protocol ${entry.guid} is in use and cannot be reinstalled`,
        STATUS.EFI_ACCESS_DENIED,
      );
    }
    entry.interface = newInterface;
    this._signal(entry.guid, handle);
  }

  /**
   * Like `HandleProtocol`: return the interface or null. Does not track use.
   * @param {EfiHandle} handle
   * @param {string|Uint8Array} guid
   */
  handleProtocol(handle, guid) {
    const record = this._requireHandle(handle);
    const entry = record.protocols.get(guidKey(guid));
    return entry ? entry.interface : null;
  }

  /** True when the handle publishes the protocol. */
  hasProtocol(handle, guid) {
    return this.handleProtocol(handle, guid) !== null;
  }

  /**
   * @param {number|string} searchType
   * @param {string|Uint8Array|number} [criteria] GUID, or notification key
   * @returns {EfiHandle[]}
   */
  locateHandle(searchType, criteria) {
    const type = searchTypeOf(searchType);
    if (type === LOCATE_SEARCH.ALL_HANDLES) {
      return [...this._handles.values()].map((record) => record.handle);
    }
    if (type === LOCATE_SEARCH.BY_PROTOCOL) {
      const key = guidKey(criteria);
      return [...this._handles.values()]
        .filter((record) => record.protocols.has(key))
        .map((record) => record.handle);
    }
    if (type === LOCATE_SEARCH.BY_REGISTER_NOTIFY) {
      const registration = this._notifications.get(Number(criteria));
      if (!registration) {
        throw new UefiStatusError('unknown registration key', STATUS.EFI_INVALID_PARAMETER);
      }
      const out = [];
      for (const record of this._handles.values()) {
        const entry = record.protocols.get(registration.guid);
        if (entry && !registration.seen.has(record.handle.id)) {
          registration.seen.add(record.handle.id);
          out.push(record.handle);
        }
      }
      return out;
    }
    throw new TypeError(`unsupported locate search type ${type}`);
  }

  /** @param {string|Uint8Array} guid @returns {EfiHandle[]} */
  locateHandleBuffer(guid) {
    return this.locateHandle(LOCATE_SEARCH.BY_PROTOCOL, guid);
  }

  /**
   * First interface matching the protocol, or throw EFI_NOT_FOUND.
   * @param {string|Uint8Array} guid
   * @param {number} [registration] notification key (unused for ordering here)
   */
  locateProtocol(guid, registration) {
    if (registration !== undefined && registration !== null) {
      const handles = this.locateHandle(LOCATE_SEARCH.BY_REGISTER_NOTIFY, registration);
      if (handles.length === 0) {
        throw new UefiStatusError(`no new handle for registration ${registration}`, STATUS.EFI_NOT_FOUND);
      }
      return this.handleProtocol(handles[0], guid);
    }
    const handles = this.locateHandleBuffer(guid);
    if (handles.length === 0) {
      throw new UefiStatusError(`no handle publishes ${guidKey(guid)}`, STATUS.EFI_NOT_FOUND);
    }
    return this.handleProtocol(handles[0], guid);
  }

  /** @param {EfiHandle} handle @returns {string[]} */
  protocolsPerHandle(handle) {
    const record = this._requireHandle(handle);
    return [...record.protocols.keys()];
  }

  /**
   * Open a protocol, tracking the consumer.
   * @param {EfiHandle} handle
   * @param {string|Uint8Array} guid
   * @param {{agent?: any, controller?: any, attributes?: number}} [options]
   * @returns {any} the interface (or `true` for TEST_PROTOCOL)
   */
  openProtocol(handle, guid, options = {}) {
    const entry = this._requireProtocol(handle, guid);
    const attributes = options.attributes === undefined
      ? OPEN_PROTOCOL.BY_HANDLE_PROTOCOL
      : options.attributes;
    const agent = options.agent === undefined ? null : options.agent;
    const controller = options.controller === undefined ? null : options.controller;

    if (attributes & OPEN_PROTOCOL.TEST_PROTOCOL) return true;

    if (attributes & OPEN_PROTOCOL.EXCLUSIVE) {
      const other = entry.opens.find(
        (open) => open.agent !== agent || open.controller !== controller,
      );
      if (other) {
        throw new UefiStatusError(
          `protocol ${entry.guid} is already open exclusively`,
          STATUS.EFI_ACCESS_DENIED,
        );
      }
    }

    if (attributes & OPEN_PROTOCOL.BY_DRIVER) {
      const driver = entry.opens.find(
        (open) => (open.attributes & OPEN_PROTOCOL.BY_DRIVER) && open.agent !== agent,
      );
      if (driver) {
        throw new UefiStatusError(
          `protocol ${entry.guid} already has a driver`,
          STATUS.EFI_ALREADY_STARTED,
        );
      }
    }

    const existing = entry.opens.find(
      (open) => open.agent === agent &&
        open.controller === controller &&
        open.attributes === attributes,
    );
    if (existing) existing.openCount += 1;
    else entry.opens.push({ agent, controller, attributes, openCount: 1 });
    return entry.interface;
  }

  /**
   * Release one open reference.
   * @param {EfiHandle} handle
   * @param {string|Uint8Array} guid
   * @param {{agent?: any, controller?: any, attributes?: number}} [options]
   */
  closeProtocol(handle, guid, options = {}) {
    const entry = this._requireProtocol(handle, guid);
    const attributes = options.attributes;
    const agent = options.agent === undefined ? null : options.agent;
    const controller = options.controller === undefined ? null : options.controller;
    // CloseProtocol() takes no attributes: close the most recent matching
    // open by agent/controller. An explicit attribute filter stays available
    // for callers that track their own open mode.
    let index = -1;
    for (let i = entry.opens.length - 1; i >= 0; i--) {
      const open = entry.opens[i];
      if (open.agent !== agent || open.controller !== controller) continue;
      if (attributes !== undefined && open.attributes !== attributes) continue;
      index = i;
      break;
    }
    if (index < 0) {
      throw new UefiStatusError(
        `protocol ${entry.guid} is not open with those parameters`,
        STATUS.EFI_NOT_FOUND,
      );
    }
    const open = entry.opens[index];
    open.openCount -= 1;
    if (open.openCount === 0) entry.opens.splice(index, 1);
  }

  /**
   * @param {EfiHandle} handle
   * @param {string|Uint8Array} guid
   * @returns {Array<{agent:any, controller:any, attributes:number, openCount:number}>}
   */
  openProtocolInformation(handle, guid) {
    const entry = this._requireProtocol(handle, guid);
    return entry.opens.map((open) => ({ ...open }));
  }

  /**
   * Register interest in future installations of a protocol.
   * @param {string|Uint8Array} guid
   * @param {any} event function, or object with `signal()` / `set()`
   * @returns {number} registration key
   */
  registerProtocolNotify(guid, event) {
    const key = this._nextNotify++;
    this._notifications.set(key, {
      guid: guidKey(guid),
      event,
      seen: new Set(),
    });
    return key;
  }

  /** @param {number} key */
  unregisterProtocolNotify(key) {
    this._notifications.delete(Number(key));
  }

  /** @param {string} guid @param {EfiHandle} handle */
  _signal(guid, handle) {
    for (const registration of this._notifications.values()) {
      if (registration.guid !== guid) continue;
      const { event } = registration;
      if (typeof event === 'function') event(handle);
      else if (event && typeof event.signal === 'function') event.signal(handle);
      else if (event && typeof event.set === 'function') event.set(handle);
      else {
        throw new UefiStatusError(
          'protocol notify event must be a function or expose signal()/set()',
          STATUS.EFI_INVALID_PARAMETER,
        );
      }
    }
  }

  /**
   * Run the driver-binding precedence rule for a controller.
   * Each driver exposes `supported(controller)` and `start(controller)`; truthy
   * (or EFI_SUCCESS) from `supported` selects it. Returns the started drivers.
   * @param {EfiHandle} controller
   * @param {Array<{supported:Function, start:Function, stop?:Function}>} drivers
   */
  connectController(controller, drivers) {
    const target = handleOf(controller);
    this._requireHandle(target);
    const started = [];
    for (const driver of drivers) {
      if (!driver || typeof driver.supported !== 'function' || typeof driver.start !== 'function') {
        throw new TypeError('driver must provide supported() and start()');
      }
      const supported = driver.supported(target);
      // EFI_DRIVER_BINDING_PROTOCOL.Supported() returns EFI_SUCCESS when the
      // driver claims the controller and an EFI_STATUS error otherwise.
      const accepted = supported === true ||
        supported === STATUS.EFI_SUCCESS ||
        supported === 0 ||
        supported === 0n;
      if (!accepted) continue;
      driver.start(target);
      started.push(driver);
    }
    this._connections.set(target.id, started);
    return started;
  }

  /** @param {EfiHandle} controller */
  disconnectController(controller) {
    const target = handleOf(controller);
    const started = this._connections.get(target.id) || [];
    for (const driver of [...started].reverse()) {
      if (typeof driver.stop === 'function') driver.stop(target);
    }
    this._connections.delete(target.id);
    return started;
  }
}

export default HandleDatabase;
