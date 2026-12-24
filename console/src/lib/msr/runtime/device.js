/**
 * Owned device identities, handles and registry.
 *
 * Devices are declared records. A registry resolves ids and names, `open()`
 * returns a handle with its own identity, and an `FdTable` can bind that handle
 * to a descriptor number. No device node, driver probe or host API is consulted.
 */

import { defineFunction } from './function.js';
import { EventEmitter, PassThrough } from './pipe.js';

/** A declared device with named, identity-bearing operations. */
export class Device extends EventEmitter {
  /** @param {{id:string, name?:string, kind?:string, description?:string,
   *   operations?:object, metadata?:object}} options */
  constructor(options = {}) {
    super();
    const id = String(options.id || '');
    if (!id) throw new Error('device: id is required');
    this.id = id;
    this.name = options.name || id;
    this.kind = options.kind || 'generic';
    this.description = options.description || '';
    this.metadata = options.metadata ? { ...options.metadata } : {};
    /** @type {Map<string, import('./function.js').Function>} */
    this.operations = new Map();
    this.handles = [];
    this._handleSequence = 0;
    for (const [name, value] of Object.entries(options.operations || {})) {
      this.defineOperation(name, value);
    }
  }

  /**
   * Add or replace a named operation. The resulting `Function` has a stable id
   * that callers can reference without relying on a host symbol.
   * @param {string} name @param {any} implementation
   */
  defineOperation(name, implementation) {
    const key = String(name);
    if (!key) throw new Error(`device ${this.id}: operation name is required`);
    const operation = defineFunction({
      ...(typeof implementation === 'function'
        ? { invoke: implementation }
        : implementation),
      id: `${this.id}:${key}`,
      name: key,
      kind: 'device-operation',
      effects: ['device'],
    });
    this.operations.set(key, operation);
    this.emit('operation', { device: this, name: key, operation });
    return operation;
  }

  /** @param {object} [options] @returns {DeviceHandle} */
  open(options = {}) {
    const index = this._handleSequence++;
    const handle = new DeviceHandle({
      id: `${this.id}:handle:${index}`,
      name: options.name || `${this.name}:${index}`,
      device: this,
      metadata: options.metadata,
    });
    this.handles.push(handle);
    this.emit('open', handle);
    return handle;
  }

  toJSON() {
    return {
      id: this.id, name: this.name, kind: this.kind,
      description: this.description,
      operations: [...this.operations.keys()],
      metadata: { ...this.metadata },
    };
  }
}

/** A stable, closeable reference to a declared device. */
export class DeviceHandle {
  /** @param {{id:string, name?:string, device:Device, metadata?:object}} options */
  constructor(options) {
    this.id = options.id;
    this.name = options.name || options.id;
    this.device = options.device;
    this.metadata = options.metadata ? { ...options.metadata } : {};
    this.opened = true;
  }

  /** @param {string} name @param {...any} args */
  invoke(name, ...args) {
    if (!this.opened) throw new Error(`${this.id}: handle is closed`);
    const operation = this.device.operations.get(String(name));
    if (!operation) throw new Error(`device ${this.device.id}: unknown operation ${name}`);
    return operation.invoke(...args);
  }

  read(...args) { return this.invoke('read', ...args); }
  write(...args) { return this.invoke('write', ...args); }
  ioctl(...args) { return this.invoke('ioctl', ...args); }
  send(...args) { return this.invoke('send', ...args); }
  receive(...args) { return this.invoke('receive', ...args); }

  close() {
    if (!this.opened) return false;
    this.opened = false;
    this.device.emit('close', this);
    return true;
  }

  toJSON() {
    return {
      id: this.id, name: this.name, device: this.device.id, open: this.opened,
      metadata: { ...this.metadata },
    };
  }
}

/** Resolution and allocation over declared devices. */
export class DeviceRegistry extends EventEmitter {
  /** @param {{id?:string}} [options] */
  constructor(options = {}) {
    super();
    this.id = options.id || 'devices';
    this.devices = new Map();
  }

  /** @param {Device} device @returns {Device} */
  register(device) {
    if (!(device instanceof Device)) throw new TypeError('register expects a Device');
    if (this.devices.has(device.id)) {
      throw new Error(`device: ${device.id} is already registered`);
    }
    this.devices.set(device.id, device);
    this.emit('register', device);
    return device;
  }

  /** @param {any} value @returns {Device} */
  resolve(value) {
    if (value instanceof Device) return value;
    const key = String(value);
    const direct = this.devices.get(key);
    if (direct) return direct;
    const found = [...this.devices.values()].find((device) => device.name === key);
    if (!found) throw new Error(`device: unknown device ${key}`);
    return found;
  }

  /** @param {any} value @returns {Device|null} */
  find(value) {
    try { return this.resolve(value); } catch { return null; }
  }

  /** @param {any} value @param {object} [options] @returns {DeviceHandle} */
  open(value, options = {}) {
    return this.resolve(value).open(options);
  }

  /**
   * Open a device and bind its handle into an `FdTable`.
   * @param {any} table @param {any} value @param {object} [options]
   */
  openFd(table, value, options = {}) {
    const device = this.resolve(value);
    const handle = device.open(options.handle);
    const fd = table.open(handle, {
      kind: options.kind || 'device',
      name: options.name || handle.name,
      flags: options.flags || 'rw',
      metadata: { device: device.id, handle: handle.id },
    });
    return { device, handle, fd };
  }

  /** Plain snapshot, ordered by registration. */
  snapshot() {
    return [...this.devices.values()].map((device) => device.toJSON());
  }
}

/**
 * Two in-memory devices with stable ids: a byte console and a packet loopback.
 * @param {{id?:string}} [options]
 */
export function createStandardDevices(options = {}) {
  const registry = new DeviceRegistry(options);
  const consoleStream = new PassThrough();
  consoleStream.name = 'console';

  const consoleDevice = new Device({
    id: 'device:console',
    name: 'console',
    kind: 'tty',
    description: 'in-memory byte console',
    operations: {
      read: (size) => consoleStream.read(size),
      write: (bytes) => consoleStream.write(bytes),
      ioctl: (command) => (command === 'name' ? consoleStream.name : null),
    },
  });

  const packets = [];
  const loopbackDevice = new Device({
    id: 'device:loopback',
    name: 'loopback',
    kind: 'network',
    description: 'in-memory packet loopback',
    operations: {
      send: (payload, metadata = {}) => {
        const packet = { payload, metadata: { ...metadata } };
        packets.push(packet);
        return packet;
      },
      receive: () => packets.shift() || null,
      ioctl: (command) => (command === 'queue' ? packets.length : null),
    },
  });

  registry.register(consoleDevice);
  registry.register(loopbackDevice);
  return registry;
}

/** @param {{id?:string}} [options] */
export function createDeviceRegistry(options = {}) {
  return new DeviceRegistry(options);
}

export default createDeviceRegistry;
