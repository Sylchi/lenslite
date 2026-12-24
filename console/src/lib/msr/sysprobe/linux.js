/**
 * Linux sysprobe collector.
 *
 * Everything here is read-only: `/proc`, `/sys`, `/etc`, `/dev` and the Node
 * `os` module. There are no subprocesses, so the probe works in minimal
 * containers and cannot accidentally execute anything it discovers. Missing
 * sources degrade to `null`; the reader records why.
 */

import { basename, join } from '../platform/path.js';
import {
  classifyDriverStore, detectContainer, detectVirtualization, parseCpuInfo,
  parseEnvNul, parseMemInfo, parseMounts, parseNetDev, parseOsRelease,
  parsePartitions, parsePciClass, parseResolvConf, parseRoute, parseSetupact,
  pciVendorName, sectorsToBytes, sizeSuffixToBytes,
} from './parse.js';
import { collectWindowsMount } from './windows.js';

const PCI_LIMIT = 256;
const USB_LIMIT = 128;
const INPUT_LIMIT = 64;
const THERMAL_LIMIT = 32;
const HWMON_LIMIT = 24;
const POWER_LIMIT = 16;
const PSEUDO_BLOCK = /^(loop|ram|zram|dm-|md\d|fd\d)/;

const PSEUDO_FS = new Set([
  'proc', 'sysfs', 'devtmpfs', 'devpts', 'cgroup', 'cgroup2', 'pstore',
  'securityfs', 'debugfs', 'tracefs', 'configfs', 'fusectl', 'bpf', 'mqueue',
  'hugetlbfs', 'autofs', 'binfmt_misc', 'rpc_pipefs', 'nsfs', 'efivarfs',
  'squashfs', 'ramfs', 'fuse.lxcfs', 'fuse.gvfsd-fuse',
]);

const NOTABLE_MODULES = new Set([
  'kvm', 'kvm_intel', 'kvm_amd', 'vhost', 'vhost_net', 'vfio', 'vfio_pci',
  'nvidia', 'nvidia_drm', 'nvidia_modeset', 'amdgpu', 'radeon', 'i915', 'xe',
  'nouveau', 'virtio', 'virtio_pci', 'virtio_net', 'virtio_blk', 'virtio_gpu',
  'overlay', 'br_netfilter', 'nf_tables', 'wireguard', 'tun', 'fuse', 'bpf',
  'xfs', 'ext4', 'btrfs', 'zfs', 'ntfs3', '9p', '9pnet_virtio',
  'snd_hda_intel', 'snd_usb_audio', 'usbhid', 'hid_multitouch', 'iwlwifi',
  'rtw88', 'r8169', 'e1000e', 'igc', 'mlx5_core', 'nvme', 'ahci', 'xhci_hcd',
]);

/** @param {import('./reader.js').ProbeReader} reader @param {string} path */
function trim(reader, path) {
  const text = reader.text(path);
  return text === null ? null : text.trim();
}

/** @param {import('./reader.js').ProbeReader} reader @param {string} path */
function num(reader, path) {
  const text = trim(reader, path);
  if (text === null) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

/** @param {string} text @param {string|null} fallback */
function firstLine(text, fallback = null) {
  if (!text) return fallback;
  const line = text.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
  return line || fallback;
}

/** @param {string} value */
function hexId(value) {
  if (!value) return null;
  const text = String(value).trim().toLowerCase();
  return /^0x[0-9a-f]+$/.test(text) ? text : null;
}

/** @param {string|number} n @param {number} [fraction] */
function celsius(n, fraction = 1) {
  const value = Number(n);
  if (!Number.isFinite(value)) return null;
  const c = value / 1000;
  return Number(c.toFixed(fraction));
}

/** @param {string} text */
function parseStatus(text) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    out[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  return out;
}

/**
 * @param {import('./reader.js').ProbeReader} reader
 * @param {any} redact
 */
function collectDmi(reader, redact) {
  const base = '/sys/class/dmi/id';
  const files = {
    sysVendor: 'sys_vendor', productName: 'product_name',
    productVersion: 'product_version', productSku: 'product_sku',
    family: 'family', productUuid: 'product_uuid', productSerial: 'product_serial',
    boardVendor: 'board_vendor', boardName: 'board_name',
    boardVersion: 'board_version', boardSerial: 'board_serial',
    biosVendor: 'bios_vendor', biosVersion: 'bios_version', biosDate: 'bios_date',
    chassisVendor: 'chassis_vendor', chassisType: 'chassis_type',
    chassisSerial: 'chassis_serial', chassisAssetTag: 'chassis_asset_tag',
  };
  /** @type {Record<string, string|null>} */
  const out = {};
  const identity = new Set(['productUuid', 'productSerial', 'boardSerial',
    'chassisSerial', 'chassisAssetTag']);
  let any = false;
  for (const [key, file] of Object.entries(files)) {
    const value = trim(reader, join(base, file));
    if (value) any = true;
    out[key] = identity.has(key) ? redact.id(value) : (value || null);
  }
  if (!any) {
    const model = trim(reader, '/proc/device-tree/model');
    if (model) return { productName: model.replace(/\0/g, ''), source: 'device-tree' };
    return null;
  }
  return out;
}

/** @param {import('./reader.js').ProbeReader} reader @param {any} cpuinfo */
function collectCpu(reader, cpuinfo, os) {
  const cache = [];
  for (const index of reader.names('/sys/devices/system/cpu/cpu0/cache') || []) {
    if (!index.startsWith('index')) continue;
    const base = `/sys/devices/system/cpu/cpu0/cache/${index}`;
    cache.push({
      level: num(reader, join(base, 'level')),
      type: trim(reader, join(base, 'type')),
      sizeBytes: sizeSuffixToBytes(trim(reader, join(base, 'size')) || ''),
      sharedCpuList: trim(reader, join(base, 'shared_cpu_list')),
    });
  }
  return {
    brand: cpuinfo.brand || (os.cpus()[0] && os.cpus()[0].model) || null,
    vendor: cpuinfo.vendor || null,
    family: cpuinfo.family,
    modelId: cpuinfo.modelId,
    stepping: cpuinfo.stepping,
    microcode: cpuinfo.microcode,
    mhz: cpuinfo.mhz,
    cacheSize: cpuinfo.cacheSize,
    physicalSockets: cpuinfo.physicalSockets,
    physicalCores: cpuinfo.physicalCores,
    threadsPerCore: cpuinfo.threadsPerCore,
    addressBits: cpuinfo.addressBits,
    flags: cpuinfo.flags.filter((flag) => /^(aes|avx|avx2|avx512[a-z0-9_]*|sha_ni|sse4_1|sse4_2|hypervisor|vmx|svm|smt)$/.test(flag)),
    cache,
    online: trim(reader, '/sys/devices/system/cpu/online'),
    possible: trim(reader, '/sys/devices/system/cpu/possible'),
    governor: trim(reader, '/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor'),
    maxKhz: num(reader, '/sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq'),
  };
}

/** @param {import('./reader.js').ProbeReader} reader */
function collectMemory(reader) {
  const parsed = parseMemInfo(reader.text('/proc/meminfo') || '');
  const b = parsed.bytes;
  return {
    totalBytes: b.MemTotal ?? null,
    freeBytes: b.MemFree ?? null,
    availableBytes: b.MemAvailable ?? null,
    buffersBytes: b.Buffers ?? null,
    cachedBytes: b.Cached ?? null,
    swapTotalBytes: b.SwapTotal ?? null,
    swapFreeBytes: b.SwapFree ?? null,
    dirtyBytes: b.Dirty ?? null,
    writebackBytes: b.Writeback ?? null,
    slabBytes: b.Slab ?? null,
    pageTablesBytes: b.PageTables ?? null,
    committedBytes: b.Committed_AS ?? null,
    hugepages: {
      total: parsed.counts.HugePages_Total ?? null,
      free: parsed.counts.HugePages_Free ?? null,
      sizeBytes: b.Hugepagesize ?? null,
    },
  };
}

/** @param {import('./reader.js').ProbeReader} reader */
function collectFirmware(reader, dmi) {
  const efi = reader.exists('/sys/firmware/efi');
  const tables = (reader.names('/sys/firmware/acpi/tables') || [])
    .filter((name) => /^[A-Z0-9]{4}$/.test(name));
  let secureBoot = null;
  if (efi) {
    const vars = reader.names('/sys/firmware/efi/efivars') || [];
    const entry = vars.find((name) => name.startsWith('SecureBoot-'));
    if (entry) {
      const raw = reader.text(join('/sys/firmware/efi/efivars', entry));
      if (raw && raw.length >= 5) {
        const value = raw.charCodeAt(4);
        secureBoot = value === 1;
      }
    }
  }
  return {
    type: efi ? 'uefi' : 'bios',
    vendor: trim(reader, '/sys/firmware/efi/fw_vendor') || dmi?.biosVendor || null,
    platformSize: trim(reader, '/sys/firmware/efi/fw_platform_size'),
    secureBoot,
    acpiTables: tables,
    dmiTables: reader.exists('/sys/firmware/dmi/tables'),
  };
}

/**
 * @param {import('./reader.js').ProbeReader} reader
 * @param {any} redact
 */
function collectBlockDevices(reader, redact) {
  /** @type {any[]} */
  const devices = [];
  for (const name of reader.names('/sys/block') || []) {
    const base = `/sys/block/${name}`;
    const partitions = (reader.names(base) || [])
      .filter((child) => child.startsWith(name) && /^[a-z0-9]+$/.test(child));
    devices.push({
      name,
      sizeBytes: sectorsToBytes(trim(reader, join(base, 'size'))),
      model: trim(reader, join(base, 'device/model')),
      vendor: trim(reader, join(base, 'device/vendor')),
      serial: redact.id(trim(reader, join(base, 'device/serial'))),
      rotational: trim(reader, join(base, 'queue/rotational')) === '1',
      removable: trim(reader, join(base, 'removable')) === '1',
      partitions,
    });
  }
  return devices;
}

/**
 * @param {import('./reader.js').ProbeReader} reader
 * @param {any} redact
 */
function collectMounts(reader, redact) {
  const mounts = parseMounts(reader.text('/proc/self/mounts') || '');
  /** @type {any[]} */
  const filesystems = [];
  const seen = new Set();
  for (const mount of mounts) {
    if (filesystems.length >= 40) break;
    if (PSEUDO_FS.has(mount.type)) continue;
    const key = `${mount.device}\0${mount.type}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const stats = reader.statfs(mount.mount);
    filesystems.push({
      device: mount.device,
      mount: redact.path(mount.mount),
      type: mount.type,
      readOnly: mount.options.includes('ro'),
      sizeBytes: stats ? stats.blocks * stats.blockSize : null,
      freeBytes: stats ? stats.availableBlocks * stats.blockSize : null,
    });
  }
  return { filesystems, count: mounts.length };
}

/** @param {import('./reader.js').ProbeReader} reader */
function collectPci(reader) {
  /** @type {any[]} */
  const devices = [];
  for (const address of reader.names('/sys/bus/pci/devices') || []) {
    if (devices.length >= PCI_LIMIT) break;
    const base = `/sys/bus/pci/devices/${address}`;
    const vendor = hexId(trim(reader, join(base, 'vendor')));
    const device = hexId(trim(reader, join(base, 'device')));
    const classCode = trim(reader, join(base, 'class'));
    const driverLink = reader.link(join(base, 'driver'));
    const parsedClass = parsePciClass(classCode);
    devices.push({
      address,
      vendorId: vendor,
      vendor: pciVendorName(vendor),
      deviceId: device,
      classCode,
      class: parsedClass.name,
      subclass: parsedClass.subclass,
      driver: driverLink ? basename(driverLink) : null,
      subsystemVendorId: hexId(trim(reader, join(base, 'subsystem_vendor'))),
      subsystemDeviceId: hexId(trim(reader, join(base, 'subsystem_device'))),
    });
  }
  /** @type {Record<string, number>} */
  const summary = {};
  for (const device of devices) summary[device.class] = (summary[device.class] || 0) + 1;
  return { devices, summary: { ...summary, total: devices.length } };
}

/** @param {import('./reader.js').ProbeReader} reader @param {any[]} pci */
function collectGraphics(reader, pci) {
  const gpus = pci.filter((device) => device.class === 'display').map((device) => ({
    address: device.address,
    vendorId: device.vendorId,
    vendor: device.vendor,
    deviceId: device.deviceId,
    driver: device.driver,
  }));
  /** @type {any[]} */
  const connectors = [];
  for (const name of reader.names('/sys/class/drm') || []) {
    if (!name.includes('-')) continue;
    const base = `/sys/class/drm/${name}`;
    connectors.push({
      name,
      status: trim(reader, join(base, 'status')),
      enabled: trim(reader, join(base, 'enabled')),
      modes: (trim(reader, join(base, 'modes')) || '').split(/\s+/).filter(Boolean).slice(0, 4),
    });
  }
  const modules = {};
  for (const module of ['nvidia', 'amdgpu', 'radeon', 'i915', 'xe', 'nouveau', 'virtio_gpu']) {
    const version = trim(reader, `/sys/module/${module}/version`);
    if (version) modules[module] = version;
  }
  return {
    gpus,
    connectors,
    driverModules: modules,
    renderNodes: reader.names('/dev/dri') || [],
    nvidia: firstLine(reader.text('/proc/driver/nvidia/version')),
  };
}

/** @param {import('./reader.js').ProbeReader} reader @param {any} redact */
function collectNetwork(reader, redact) {
  const counters = parseNetDev(reader.text('/proc/net/dev') || '');
  /** @type {any[]} */
  const interfaces = [];
  for (const name of reader.names('/sys/class/net') || []) {
    if (name === 'lo') continue;
    const base = `/sys/class/net/${name}`;
    const stats = counters[name] || {};
    interfaces.push({
      name,
      mac: redact.mac(trim(reader, join(base, 'address'))),
      state: trim(reader, join(base, 'operstate')),
      mtu: num(reader, join(base, 'mtu')),
      speedMbps: num(reader, join(base, 'speed')),
      duplex: trim(reader, join(base, 'duplex')),
      carrier: trim(reader, join(base, 'carrier')) === '1',
      type: num(reader, join(base, 'type')),
      wireless: reader.exists(join(base, 'wireless')),
      rxBytes: stats.rxBytes ?? null,
      txBytes: stats.txBytes ?? null,
      rxPackets: stats.rxPackets ?? null,
      txPackets: stats.txPackets ?? null,
    });
  }
  const route = parseRoute(reader.text('/proc/net/route') || '');
  const resolv = parseResolvConf(reader.text('/etc/resolv.conf') || '');
  return {
    interfaces,
    defaultGateway: route.defaultGateway,
    nameservers: resolv.nameservers,
    searchDomains: resolv.search,
  };
}

/** @param {import('./reader.js').ProbeReader} reader @param {any} redact */
function collectUsb(reader, redact) {
  /** @type {any[]} */
  const devices = [];
  for (const name of reader.names('/sys/bus/usb/devices') || []) {
    if (devices.length >= USB_LIMIT) break;
    const base = `/sys/bus/usb/devices/${name}`;
    const vendorId = trim(reader, join(base, 'idVendor'));
    if (!vendorId) continue;
    devices.push({
      name,
      vendorId,
      productId: trim(reader, join(base, 'idProduct')),
      product: trim(reader, join(base, 'product')),
      manufacturer: trim(reader, join(base, 'manufacturer')),
      serial: redact.id(trim(reader, join(base, 'serial'))),
      speedMbps: num(reader, join(base, 'speed')),
      bus: num(reader, join(base, 'busnum')),
      device: num(reader, join(base, 'devnum')),
    });
  }
  return devices;
}

/** @param {import('./reader.js').ProbeReader} reader */
function collectSensors(reader) {
  /** @type {any[]} */
  const thermal = [];
  for (const name of reader.names('/sys/class/thermal') || []) {
    if (!name.startsWith('thermal_zone')) continue;
    if (thermal.length >= THERMAL_LIMIT) break;
    const base = `/sys/class/thermal/${name}`;
    thermal.push({
      zone: name,
      type: trim(reader, join(base, 'type')),
      celsius: celsius(num(reader, join(base, 'temp'))),
    });
  }
  /** @type {any[]} */
  const hwmon = [];
  for (const name of reader.names('/sys/class/hwmon') || []) {
    if (hwmon.length >= HWMON_LIMIT) break;
    const base = `/sys/class/hwmon/${name}`;
    /** @type {Record<string, number|null>} */
    const temps = {};
    for (const file of reader.names(base) || []) {
      if (!/^temp\d+_input$/.test(file)) continue;
      const label = (trim(reader, join(base, file.replace('_input', '_label'))) || file)
        .replace(/_input$/, '');
      temps[label] = celsius(num(reader, join(base, file)));
    }
    /** @type {Record<string, number|null>} */
    const fans = {};
    for (const file of reader.names(base) || []) {
      if (!/^fan\d+_input$/.test(file)) continue;
      fans[file.replace('_input', '')] = num(reader, join(base, file));
    }
    hwmon.push({
      name: trim(reader, join(base, 'name')) || name,
      temperaturesC: temps,
      fansRpm: fans,
    });
  }
  /** @type {any[]} */
  const power = [];
  for (const name of reader.names('/sys/class/power_supply') || []) {
    if (power.length >= POWER_LIMIT) break;
    const base = `/sys/class/power_supply/${name}`;
    power.push({
      name,
      type: trim(reader, join(base, 'type')),
      status: trim(reader, join(base, 'status')),
      capacityPercent: num(reader, join(base, 'capacity')),
      online: trim(reader, join(base, 'online')) === '1',
      powerNowUw: num(reader, join(base, 'power_now')),
      energyNowUwh: num(reader, join(base, 'energy_now')),
    });
  }
  return { thermal, hwmon, power };
}

/** @param {import('./reader.js').ProbeReader} reader */
function collectAudio(reader) {
  const text = reader.text('/proc/asound/cards') || '';
  /** @type {{index: number|null, id: string|null, driver: string|null}[]} */
  const cards = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+\[([^\]]*)\]:\s*(.+)/.exec(line);
    if (match) {
      cards.push({ index: Number(match[1]), id: match[2].trim(), driver: match[3].trim() });
    }
  }
  if (!cards.length) {
    for (const name of reader.names('/sys/class/sound') || []) {
      if (!name.startsWith('card')) continue;
      cards.push({
        index: Number(name.replace(/\D/g, '')) || null,
        id: trim(reader, `/sys/class/sound/${name}/id`),
        driver: null,
      });
    }
  }
  return { cards, devices: reader.names('/dev/snd') || [] };
}

/** @param {import('./reader.js').ProbeReader} reader */
function collectInput(reader) {
  /** @type {{event: string, name: string|null}[]} */
  const devices = [];
  for (const name of reader.names('/sys/class/input') || []) {
    if (!name.startsWith('event')) continue;
    if (devices.length >= INPUT_LIMIT) break;
    devices.push({
      event: name,
      name: trim(reader, `/sys/class/input/${name}/device/name`),
    });
  }
  return { devices, nodeCount: (reader.names('/dev/input') || []).length };
}

/** @param {import('./reader.js').ProbeReader} reader */
function collectDev(reader) {
  const entries = reader.list('/dev') || [];
  /** @type {Record<string, number>} */
  const byType = { directory: 0, file: 0, symlink: 0, other: 0 };
  for (const entry of entries) {
    const bucket = entry.isDirectory ? 'directory'
      : entry.isSymbolicLink ? 'symlink'
        : entry.isFile ? 'file' : 'other';
    byType[bucket] = (byType[bucket] || 0) + 1;
  }
  const notable = ['dri', 'kvm', 'vfio', 'nvidia', 'nvidiactl', 'snd', 'input',
    'mem', 'null', 'zero', 'random', 'urandom', 'tty', 'pts', 'shm', 'mqueue',
    'ptmx', 'net', 'hpet', 'rtc', 'fuse', 'loop-control', 'core', 'full']
    .filter((name) => entries.some((entry) => entry.name === name));
  return {
    entries: entries.length,
    byType,
    notable,
    dri: reader.names('/dev/dri') || [],
    input: reader.names('/dev/input') || [],
    sound: reader.names('/dev/snd') || [],
  };
}

/** @param {import('./reader.js').ProbeReader} reader @param {string[]} moduleNames */
function collectModules(reader, moduleNames) {
  return {
    count: moduleNames.length,
    notable: moduleNames.filter((name) => NOTABLE_MODULES.has(name)),
  };
}

/** @param {import('./reader.js').ProbeReader} reader */
function collectContainer(reader, env) {
  const cgroup = reader.text('/proc/self/cgroup') || '';
  const mountInfo = reader.text('/proc/self/mountinfo') || '';
  const markers = {
    dockerenv: reader.exists('/.dockerenv'),
    containerenv: reader.exists('/run/.containerenv'),
  };
  const status = parseStatus(reader.text('/proc/self/status') || '');
  return {
    ...detectContainer({ cgroup, mountInfo, env, markers }),
    init: firstLine(reader.text('/proc/1/comm')),
    sandbox: {
      seccomp: status.Seccomp ?? null,
      noNewPrivs: status.NoNewPrivs ?? null,
      capabilitiesEffective: status.CapEff ?? null,
      cpusAllowed: status.Cpus_allowed_list ?? null,
      memoryRssKb: status.VmRSS ? Number.parseInt(status.VmRSS, 10) : null,
    },
  };
}

/** @param {import('./reader.js').ProbeReader} reader */
function collectSoftware(reader, osRelease, kernel) {
  /** @type {Record<string, string|null>} */
  const packageManagers = {};
  for (const [name, path] of Object.entries({
    dpkg: '/var/lib/dpkg/status',
    rpm: '/var/lib/rpm',
    apk: '/lib/apk/db/installed',
    pacman: '/var/lib/pacman/local',
    snap: '/snap',
    flatpak: '/var/lib/flatpak',
  })) {
    packageManagers[name] = reader.exists(path) ? path : null;
  }
  let glibc = null;
  try {
    const report = typeof process.report?.getReport === 'function'
      ? process.report.getReport().header : null;
    glibc = report?.glibcVersionRuntime || null;
  } catch {
    glibc = null;
  }
  return {
    os: osRelease,
    kernel,
    libc: { glibc },
    packageManagers,
    systemd: reader.exists('/run/systemd/system'),
    shells: ['/bin/sh', '/bin/bash', '/bin/zsh', '/bin/fish', '/bin/dash']
      .filter((path) => reader.exists(path)),
  };
}

/** @param {any} os @param {Record<string, string>} env @param {any} redact */
export function collectRuntime(os, env, redact) {
  return {
    node: process.version,
    versions: {
      v8: process.versions.v8,
      openssl: process.versions.openssl,
      uv: process.versions.uv,
      zlib: process.versions.zlib,
      sqlite: process.versions.sqlite || null,
    },
    execPath: redact ? redact.path(process.execPath) : process.execPath,
    argv0: redact ? redact.text(process.argv0) : process.argv0,
    pid: process.pid,
    features: Object.fromEntries(Object.entries(process.features || {})
      .map(([key, value]) => [key, typeof value === 'boolean' ? value : null])),
    env: {
      shell: env.SHELL || null,
      term: env.TERM || null,
      lang: env.LANG || null,
      lcAll: env.LC_ALL || null,
      container: env.container || null,
      wslDistro: env.WSL_DISTRO_NAME || null,
      wslInterop: env.WSL_INTEROP ? true : null,
    },
  };
}

/** Pick the Windows drive mounted under `/mnt/<letter>` by WSL. */
function findWindowsMount(reader) {
  const mounts = parseMounts(reader.text('/proc/self/mounts') || '');
  for (const mount of mounts) {
    if (!/^\/mnt\/[a-z]$/i.test(mount.mount)) continue;
    if (!['drvfs', '9p', 'v9fs', 'cifs'].includes(mount.type)) continue;
    if (reader.exists(join(mount.mount, 'Windows', 'System32'))) return mount.mount;
  }
  return null;
}

/**
 * @param {{reader: import('./reader.js').ProbeReader, redact: any,
 *          env: Record<string, string>, os: any, platform: string,
 *          deep?: boolean}} ctx
 */
export function collectLinux(ctx) {
  const { reader, redact, env, os } = ctx;
  const cpuinfo = parseCpuInfo(reader.text('/proc/cpuinfo') || '');
  const osRelease = parseOsRelease(reader.text('/etc/os-release') ||
    reader.text('/usr/lib/os-release') || '');
  const version = trim(reader, '/proc/version');
  const stat = reader.text('/proc/stat') || '';
  const btime = /^btime\s+(\d+)\s*$/m.exec(stat);
  const kernel = {
    release: os.release(),
    version,
    build: firstLine(reader.text('/proc/version_signature')),
    cmdline: trim(reader, '/proc/cmdline'),
    bootTime: btime ? new Date(Number(btime[1]) * 1000).toISOString() : null,
    uptimeSeconds: Math.round(os.uptime()),
  };
  const dmi = collectDmi(reader, redact);
  const pci = collectPci(reader);
  const modules = reader.names('/sys/module') || [];
  const cpu = collectCpu(reader, cpuinfo, os);
  const memory = collectMemory(reader);
  const firmware = collectFirmware(reader, dmi);
  const container = collectContainer(reader, env);
  const windowsMount = findWindowsMount(reader);
  const windows = windowsMount
    ? collectWindowsMount(ctx, windowsMount)
    : null;
  const virtualization = detectVirtualization({
    cpu: cpuinfo,
    dmi: dmi || {},
    kernelVersion: version || '',
    env,
    sysHypervisor: trim(reader, '/sys/hypervisor/type'),
    virtio: modules.some((name) => name.startsWith('virtio') || name === 'vhost_net'),
    setupact: windows?.setupact || null,
  });
  const virtualType = windows?.firmware?.type || null;
  const environment = {
    kind: virtualization.kind === 'wsl' ? 'wsl'
      : container.detected ? 'container' : virtualization.kind,
    virtualization,
    container,
    firmware: {
      type: virtualType || firmware.type,
      guestType: virtualType && virtualType !== firmware.type ? firmware.type : null,
      source: virtualType ? 'windows-host' : 'linux-sysfs',
      vendor: firmware.vendor,
      secureBoot: firmware.secureBoot,
    },
    init: container.init,
    wsl: virtualization.kind === 'wsl' ? {
      distro: env.WSL_DISTRO_NAME || null,
      interop: env.WSL_INTEROP || null,
      windowsMount,
    } : null,
    host: virtualization.kind === 'wsl' ? 'windows' : null,
  };
  const mounts = collectMounts(reader, redact);
  const blockDevices = collectBlockDevices(reader, redact);
  const pseudo = blockDevices.filter((device) => PSEUDO_BLOCK.test(device.name));
  const realDevices = blockDevices.filter((device) => !PSEUDO_BLOCK.test(device.name));
  firmware.hostType = virtualType;
  return {
    environment,
    cpu,
    memory,
    firmware,
    dmi,
    storage: {
      devices: realDevices,
      pseudoDevices: { count: pseudo.length, names: pseudo.map((d) => d.name) },
      partitions: parsePartitions(reader.text('/proc/partitions') || '').slice(0, 128),
      filesystems: mounts.filesystems,
      mountCount: mounts.count,
    },
    pci,
    graphics: collectGraphics(reader, pci.devices),
    network: collectNetwork(reader, redact),
    usb: collectUsb(reader, redact),
    sensors: collectSensors(reader),
    audio: collectAudio(reader),
    input: collectInput(reader),
    devices: collectDev(reader),
    kernelModules: collectModules(reader, modules),
    software: collectSoftware(reader, osRelease, kernel),
    runtime: collectRuntime(os, env, redact),
    windows,
  };
}
