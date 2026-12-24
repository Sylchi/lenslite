/**
 * Windows sysprobe collector.
 *
 * Native Windows has no `/proc`: the Node `os` module plus the Windows
 * directory tree are the only dependency-free sources. The tree is still
 * honest — `Panther/setupact.log` records the firmware type and edition, the
 * DriverStore directory names identify installed driver families, and
 * `INF/setupapi.dev.log` records the PCI/USB hardware IDs that were installed.
 *
 * The same scanner runs from WSL against `/mnt/c`, which is why
 * `collectWindowsMount` takes a root path instead of reading
 * `process.env.SystemRoot`.
 */

import { dirname, join } from '../platform/path.js';
import {
  classifyDriverStore, detectVirtualization, parseSetupact,
} from './parse.js';

const SOFTWARE_LIMIT = 200;

/** @param {string} root @param {string} tail @param {boolean} deep */
function readSetupact(reader, root, deep) {
  const candidates = [
    join(root, 'Panther', 'setupact.log'),
    join(root, 'Panther', 'UnattendGC', 'setupact.log'),
  ];
  const chunk = deep ? 4 << 20 : 2 << 20;
  for (const path of candidates) {
    const stat = reader.stat(path);
    if (!stat) continue;
    const size = Number(stat.size) || 0;
    let text;
    if (size > chunk * 1.5) {
      // Setup writes the edition/firmware lines at the start and the final
      // image details at the end; neither end alone is enough.
      const head = reader.text(path, { maxBytes: chunk }) || '';
      const tail = reader.text(path, { tail: chunk }) || '';
      text = `${head}\n${tail}`;
    } else {
      text = reader.text(path, { maxBytes: chunk * 2 });
    }
    if (text) return { path, text };
  }
  return null;
}

/**
 * Hardware IDs recorded by the Windows device installer.
 * @param {import('./reader.js').ProbeReader} reader @param {string} root
 */
function readSetupapiDevices(reader, root) {
  const text = reader.text(join(root, 'INF', 'setupapi.dev.log'),
    { tail: 4 << 20 });
  if (!text) return null;
  /** @type {Set<string>} */
  const pci = new Set();
  /** @type {Set<string>} */
  const usb = new Set();
  for (const match of text.matchAll(/PCI\\VEN_([0-9A-F]{4})&DEV_([0-9A-F]{4})/gi)) {
    pci.add(`PCI\\VEN_${match[1].toUpperCase()}&DEV_${match[2].toUpperCase()}`);
  }
  for (const match of text.matchAll(/USB\\VID_([0-9A-F]{4})&PID_([0-9A-F]{4})/gi)) {
    usb.add(`USB\\VID_${match[1].toUpperCase()}&PID_${match[2].toUpperCase()}`);
  }
  return {
    pciDevices: [...pci].slice(0, 64),
    usbDevices: [...usb].slice(0, 64),
    pciCount: pci.size,
    usbCount: usb.size,
  };
}

/** @param {import('./reader.js').ProbeReader} reader @param {string[]} drives */
function collectDrives(reader, drives) {
  /** @type {any[]} */
  const out = [];
  for (const drive of drives) {
    const stats = reader.statfs(drive);
    out.push({
      root: drive,
      sizeBytes: stats ? stats.blocks * stats.blockSize : null,
      freeBytes: stats ? stats.availableBlocks * stats.blockSize : null,
    });
  }
  return out;
}

/** @param {import('./reader.js').ProbeReader} reader @param {string} root */
function collectProgramFiles(reader, root) {
  /** @type {Record<string, string[]>} */
  const groups = {};
  for (const dir of ['Program Files', 'Program Files (x86)']) {
    const names = reader.names(join(root, dir));
    if (names) groups[dir] = names.slice(0, SOFTWARE_LIMIT);
  }
  return groups;
}

/**
 * Scan a Windows directory tree. `root` is the Windows directory
 * (`C:\Windows` or `/mnt/c/Windows`).
 *
 * @param {{reader: import('./reader.js').ProbeReader, redact: any,
 *          env: Record<string, string>, os: any, deep?: boolean}} ctx
 * @param {string} root
 * @param {{mount?: string, drives?: string[], parent?: string}} [opts]
 */
export function scanWindows(ctx, root, opts = {}) {
  const { reader, env, deep } = ctx;
  const setupactRaw = readSetupact(reader, root, !!deep);
  const setupact = setupactRaw ? parseSetupact(setupactRaw.text) : null;
  const driverStoreNames = reader.names(join(root, 'System32', 'DriverStore',
    'FileRepository'));
  const driverStore = driverStoreNames ? classifyDriverStore(driverStoreNames) : null;
  const parent = opts.parent || (opts.mount ? join(opts.mount)
    : (/^[A-Za-z]:\\?$/.test(String(env.SystemDrive || ''))
      ? env.SystemDrive : dirname(root)));
  const drives = collectDrives(reader,
    opts.drives || (opts.mount
      ? (reader.names(opts.mount) || []).filter((n) => /^[a-z]$/i.test(n))
        .map((n) => join(opts.mount, n))
      : 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((letter) => `${letter}:\\`)));
  const users = reader.names(join(parent, 'Users'));
  return {
    systemRoot: root,
    computerName: ctx.redact.id(env.COMPUTERNAME || ctx.os.hostname()),
    domain: ctx.redact.id(env.USERDOMAIN),
    session: env.SESSIONNAME || null,
    processorIdentifier: env.PROCESSOR_IDENTIFIER || null,
    processorArchitecture: env.PROCESSOR_ARCHITECTURE || null,
    processorLevel: env.PROCESSOR_LEVEL || null,
    processorRevision: env.PROCESSOR_REVISION || null,
    logicalProcessors: Number(env.NUMBER_OF_PROCESSORS) || ctx.os.cpus().length,
    kernel: {
      release: ctx.os.release(),
      version: ctx.os.version(),
      arch: ctx.os.arch(),
    },
    setupact,
    firmware: {
      type: setupact?.bootEnvironment
        ? (/uefi|efi/i.test(setupact.bootEnvironment) ? 'uefi' : 'bios')
        : null,
      bootEnvironment: setupact?.bootEnvironment || null,
      productName: setupact?.productName || null,
      edition: setupact?.edition || null,
      osVersion: setupact?.osVersion || null,
      installationType: setupact?.installationType || null,
    },
    driverStore,
    setupapi: deep ? readSetupapiDevices(reader, root) : null,
    drives,
    programFiles: collectProgramFiles(reader, parent),
    userCount: users ? users.length : null,
  };
}

/** @param {import('./reader.js').ProbeReader} reader @param {any} redact @param {any} os */
function collectNetwork(reader, redact, os) {
  const raw = os.networkInterfaces();
  /** @type {any[]} */
  const interfaces = [];
  for (const [name, addresses] of Object.entries(raw)) {
    if (!addresses) continue;
    const first = addresses[0] || {};
    interfaces.push({
      name,
      mac: redact.mac(first.mac),
      addresses: addresses
        .filter((address) => !address.internal)
        .map((address) => ({ family: address.family, address: address.address,
          netmask: address.netmask, cidr: address.cidr })),
    });
  }
  return { interfaces, defaultGateway: null, nameservers: [] };
}

/**
 * Native Windows probe. The Windows directory and drive roots come from the
 * process environment; no registry or WMI access is attempted because Node
 * exposes neither without a native addon.
 *
 * @param {{reader: import('./reader.js').ProbeReader, redact: any,
 *          env: Record<string, string>, os: any, deep?: boolean}} ctx
 */
export function collectWindows(ctx) {
  const { env, os } = ctx;
  const root = env.SystemRoot || env.windir || 'C:\\Windows';
  const mounted = /^[A-Za-z]:\\?$/.test(String(env.SystemDrive || ''));
  const parent = mounted ? env.SystemDrive : dirname(root);
  const windows = scanWindows(ctx, root, { parent });
  const setupact = windows.setupact;
  const virtualization = detectVirtualization({
    cpu: null,
    dmi: { productName: windows.firmware.productName || '' },
    kernelVersion: `${os.release()} ${os.version()}`,
    env,
    setupact,
  });
  const cpu = os.cpus();
  return {
    environment: {
      kind: virtualization.kind,
      virtualization,
      container: { kind: null, evidence: [], detected: false },
      firmware: {
        type: windows.firmware.type,
        vendor: null,
        secureBoot: null,
      },
      init: null,
      host: 'windows',
      wsl: null,
    },
    cpu: {
      brand: cpu[0]?.model || windows.processorIdentifier || null,
      vendor: windows.processorIdentifier || null,
      family: windows.processorLevel,
      modelId: windows.processorRevision,
      stepping: null,
      microcode: null,
      mhz: cpu[0]?.speed || null,
      cacheSize: null,
      physicalSockets: null,
      physicalCores: null,
      threadsPerCore: null,
      addressBits: null,
      flags: [],
      cache: [],
      online: null,
      possible: null,
      governor: null,
      maxKhz: null,
    },
    memory: {
      totalBytes: os.totalmem(),
      freeBytes: os.freemem(),
      availableBytes: os.freemem(),
      hugepages: { total: null, free: null, sizeBytes: null },
    },
    firmware: windows.firmware,
    dmi: null,
    storage: { devices: [], partitions: [], filesystems: [], drives: windows.drives, mountCount: null },
    pci: { devices: [], summary: { total: 0 } },
    graphics: { gpus: [], connectors: [], driverModules: {},
      renderNodes: [], nvidia: null },
    network: collectNetwork(ctx.reader, ctx.redact, os),
    usb: [],
    sensors: { thermal: [], hwmon: [], power: [] },
    audio: { cards: [], devices: [] },
    input: { devices: [], nodeCount: null },
    devices: { entries: 0, byType: {}, notable: [], dri: [], input: [], sound: [] },
    kernelModules: { count: null, notable: [] },
    software: {
      os: { name: windows.firmware.productName, version: windows.firmware.osVersion },
      kernel: windows.kernel,
      libc: { glibc: null },
      packageManagers: {},
      systemd: false,
      shells: [],
    },
    windows,
  };
}

/**
 * Windows view from a WSL mount. Only the Windows-side sections are returned;
 * CPU, memory and network already came from the Linux collector.
 * @param {{reader: import('./reader.js').ProbeReader, redact: any,
 *          env: Record<string, string>, os: any, deep?: boolean}} ctx
 * @param {string} mount
 */
export function collectWindowsMount(ctx, mount) {
  return scanWindows(ctx, join(mount, 'Windows'), { mount });
}
