/**
 * Pure parsers for sysprobe sources.
 *
 * Every function here takes text (or plain data) and returns a plain object;
 * none of them touch the filesystem. That keeps the parsing rules testable
 * against fixtures and lets the Linux and Windows collectors share the same
 * vocabulary.
 */

/** Strip surrounding single or double quotes and trim. @param {unknown} value */
export function unquote(value) {
  const text = String(value ?? '').trim();
  if (text.length >= 2) {
    const first = text[0];
    const last = text[text.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return text.slice(1, -1);
    }
  }
  return text;
}

/**
 * `KEY=value` lines (`/etc/os-release`, `os-release`, Windows setupact pairs).
 * Keys are lowercased so later lookups do not care about the source spelling.
 * @param {string} text
 */
export function parseOsRelease(text) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    out[trimmed.slice(0, eq).trim().toLowerCase()] = unquote(trimmed.slice(eq + 1));
  }
  return out;
}

/**
 * Parse one `Key: value` document (`/proc/cpuinfo` blocks, `/proc/meminfo`).
 * @param {string} text
 * @param {{lower?: boolean}} [opts]
 */
export function parseKeyValue(text, opts = {}) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (!key) continue;
    out[opts.lower ? key.toLowerCase() : key] = value;
  }
  return out;
}

/** Split `KEY=value` lines separated by NUL bytes (`/proc/self/environ`). */
export function parseEnvNul(text) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const entry of String(text || '').split('\0')) {
    if (!entry) continue;
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    out[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return out;
}

/**
 * `/proc/meminfo`: values carry `kB` or nothing. Return the raw strings, the
 * byte values for `kB` rows and the unitless counts (hugepages, etc.).
 * @param {string} text
 */
export function parseMemInfo(text) {
  /** @type {Record<string, string>} */
  const raw = {};
  /** @type {Record<string, number>} */
  const bytes = {};
  /** @type {Record<string, number>} */
  const counts = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_()]+):\s*(\d+)(?:\s*([A-Za-z]+))?\s*$/.exec(line);
    if (!match) continue;
    const [, key, value, unit] = match;
    raw[key] = unit ? `${value} ${unit}` : value;
    const n = Number(value);
    if (unit === 'kB') bytes[key] = n * 1024;
    else if (!unit) counts[key] = n;
  }
  return { raw, bytes, counts };
}

/**
 * `/proc/cpuinfo` has one block per logical processor on x86 and one block per
 * core on arm64. Values are kept as strings; the summary is what the report
 * exposes.
 * @param {string} text
 */
export function parseCpuInfo(text) {
  const blocks = String(text || '')
    .split(/\n\s*\n/)
    .map((block) => parseKeyValue(block))
    .filter((block) => Object.keys(block).length > 0);

  const first = blocks[0] || {};
  const brand = first['model name'] || first.Processor || first.Hardware ||
    first['cpu model'] || first['CPU implementer'] || '';
  const flags = new Set(String(first.flags || first.Features || '')
    .split(/\s+/).filter(Boolean));
  const physicalIds = new Set();
  const coreKeys = new Set();
  for (const block of blocks) {
    const physical = block['physical id'];
    const core = block['core id'];
    if (physical !== undefined) physicalIds.add(physical);
    coreKeys.add(`${physical ?? 0}:${core ?? block.processor ?? coreKeys.size}`);
  }
  const siblings = Number(first.siblings || 0) || blocks.length;
  const coresPerSocket = Number(first['cpu cores'] || 0) || coreKeys.size;

  return {
    processors: blocks.length,
    brand: brand.trim(),
    vendor: (first.vendor_id || first['CPU implementer'] || '').trim(),
    family: first['cpu family'] || null,
    modelId: first.model || null,
    stepping: first.stepping || null,
    microcode: first.microcode || null,
    mhz: Number(first['cpu MHz'] || 0) || null,
    cacheSize: first['cache size'] || null,
    physicalSockets: physicalIds.size || null,
    physicalCores: coreKeys.size || null,
    threadsPerCore: coresPerSocket ? Math.max(1, Math.round(siblings / coresPerSocket)) : null,
    addressBits: first['address sizes'] || null,
    flags: [...flags],
    hasFlag: (name) => flags.has(name),
  };
}

/** Decode the octal escapes mount tables use for spaces and tabs. */
export function decodeMountField(value) {
  return String(value || '').replace(/\\([0-7]{3})/g,
    (_, octal) => String.fromCharCode(parseInt(octal, 8)));
}

/**
 * `/proc/self/mounts` or `/proc/mounts`: device, mount point, type, options.
 * @param {string} text
 */
export function parseMounts(text) {
  /** @type {{device: string, mount: string, type: string, options: string[]}[]} */
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    out.push({
      device: decodeMountField(parts[0]),
      mount: decodeMountField(parts[1]),
      type: parts[2],
      options: parts[3].split(',').filter(Boolean),
    });
  }
  return out;
}

/** `/proc/partitions`, including the header row (skipped). */
export function parsePartitions(text) {
  /** @type {{major: number, minor: number, blocks: number, name: string}[]} */
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length !== 4 || !/^\d+$/.test(parts[0])) continue;
    out.push({
      major: Number(parts[0]),
      minor: Number(parts[1]),
      blocks: Number(parts[2]),
      name: parts[3],
    });
  }
  return out;
}

/** `/proc/net/dev`: byte and packet counters per interface. */
export function parseNetDev(text) {
  /** @type {Record<string, {rxBytes: number, txBytes: number, rxPackets: number, txPackets: number}>} */
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const name = line.slice(0, colon).trim();
    const fields = line.slice(colon + 1).trim().split(/\s+/).map(Number);
    if (!name || fields.length < 16 || fields.some(Number.isNaN)) continue;
    out[name] = {
      rxBytes: fields[0], rxPackets: fields[1],
      txBytes: fields[8], txPackets: fields[9],
    };
  }
  return out;
}

/** Little-endian hex IPv4 (`0100007F` -> `127.0.0.1`). */
export function ipv4FromHex(hex) {
  const n = Number.parseInt(String(hex), 16);
  if (!Number.isFinite(n)) return null;
  return [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255].join('.');
}

/** `/proc/net/route`: the default route and every on-link route. */
export function parseRoute(text) {
  /** @type {{iface: string, destination: string, gateway: string, mask: string}[]} */
  const routes = [];
  for (const line of String(text || '').split(/\r?\n/).slice(1)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 8) continue;
    const destination = ipv4FromHex(parts[1]);
    const gateway = ipv4FromHex(parts[2]);
    const mask = ipv4FromHex(parts[7]);
    if (!destination || !gateway || !mask) continue;
    routes.push({ iface: parts[0], destination, gateway, mask });
  }
  const fallback = routes.find((r) => r.destination === '0.0.0.0' &&
    r.mask === '0.0.0.0') || null;
  return { routes, defaultGateway: fallback ? fallback.gateway : null };
}

/** `/etc/resolv.conf`: nameserver and search-domain lines. */
export function parseResolvConf(text) {
  /** @type {string[]} */
  const nameservers = [];
  /** @type {string[]} */
  const search = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const [key, ...rest] = trimmed.split(/\s+/);
    if (key === 'nameserver' && rest[0]) nameservers.push(rest[0]);
    else if (key === 'search') search.push(...rest);
  }
  return { nameservers, search };
}

const PCI_VENDORS = new Map(Object.entries({
  0x8086: 'Intel', 0x10de: 'NVIDIA', 0x1002: 'AMD/ATI', 0x1022: 'AMD',
  0x1af4: 'Red Hat (virtio)', 0x1b36: 'QEMU', 0x15ad: 'VMware',
  0x80ee: 'VirtualBox', 0x1414: 'Microsoft', 0x10ec: 'Realtek',
  0x14e4: 'Broadcom', 0x168c: 'Qualcomm Atheros', 0x1d0f: 'Amazon',
  0x1ae0: 'Google', 0x106b: 'Apple', 0x1a03: 'ASPEED', 0x1b21: 'ASMedia',
  0x144d: 'Samsung', 0x1344: 'Micron', 0x1c5c: 'SK hynix', 0x1987: 'Phison',
  0x10b7: '3Com', 0x1011: 'DEC', 0x108e: 'Oracle/Sun', 0x1d17: 'Zhaoxin',
}).map(([k, v]) => [Number(k), v]));

const PCI_CLASSES = new Map(Object.entries({
  0x00: 'unclassified', 0x01: 'storage', 0x02: 'network', 0x03: 'display',
  0x04: 'multimedia', 0x05: 'memory', 0x06: 'bridge', 0x07: 'communication',
  0x08: 'system', 0x09: 'input', 0x0a: 'docking', 0x0b: 'processor',
  0x0c: 'serial bus', 0x0d: 'wireless', 0x0e: 'intelligent',
  0x0f: 'satellite', 0x10: 'encryption', 0x11: 'signal processing',
  0x12: 'accelerator', 0x13: 'instrumentation', 0x40: 'coprocessor',
  0xff: 'unassigned',
}).map(([k, v]) => [Number(k), v]));

/**
 * Decode a sysfs PCI class word (`0x030000`): major class, subclass, prog-if.
 * @param {string|number} value
 */
export function parsePciClass(value) {
  const n = typeof value === 'number' ? value : Number.parseInt(String(value), 16);
  if (!Number.isFinite(n)) return { code: null, class: null, subclass: null, name: 'unknown' };
  const major = (n >>> 16) & 0xff;
  const sub = (n >>> 8) & 0xff;
  const prog = n & 0xff;
  const name = PCI_CLASSES.get(major) || `class-${major.toString(16)}`;
  return { code: n, class: major, subclass: sub, progIf: prog, name };
}

/** Friendly vendor name for a sysfs PCI vendor id. @param {string|number} id */
export function pciVendorName(id) {
  const n = typeof id === 'number' ? id : Number.parseInt(String(id), 16);
  return PCI_VENDORS.get(n) || null;
}

/** Normalise a sysfs decimal `size` (512-byte sectors) to bytes. */
export function sectorsToBytes(value) {
  const n = Number.parseInt(String(value), 10);
  return Number.isFinite(n) ? n * 512 : null;
}

/**
 * Convert a sysfs size string (`64K`, `512K`, `8M`) into bytes. Cache sizes in
 * `/sys/.../cache/indexN/size` use these suffixes.
 * @param {string} value
 */
export function sizeSuffixToBytes(value) {
  const match = /^(\d+)\s*([KMGT]?)B?$/i.exec(String(value || '').trim());
  if (!match) return null;
  const n = Number(match[1]);
  const power = { '': 0, K: 1, M: 2, G: 3, T: 4 }[match[2].toUpperCase()] ?? 0;
  return n * 1024 ** power;
}

/** Parse `/proc/version` style strings plus DMI evidence into one guess. */
export function detectVirtualization(input) {
  const {
    cpu = null, dmi = {}, kernelVersion = '', env = {},
    sysHypervisor = null, virtio = false, setupact = null,
  } = input;
  /** @type {{kind: string, why: string}[]} */
  const evidence = [];
  const add = (kind, why) => evidence.push({ kind, why });
  const dmiText = [dmi.sys_vendor, dmi.product_name, dmi.product_version,
    dmi.board_vendor, dmi.board_name, dmi.bios_vendor, dmi.bios_version]
    .filter(Boolean).join(' ').toLowerCase();
  const cpuText = String(cpu?.brand || '').toLowerCase();
  const versionText = String(kernelVersion || '').toLowerCase();
  const setupText = JSON.stringify(setupact || {}).toLowerCase();

  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP || versionText.includes('microsoft')) {
    add('wsl', 'WSL environment or Microsoft kernel release');
  }
  if (dmiText.includes('vmware') || versionText.includes('vmware')) add('vmware', 'DMI/kernel mentions VMware');
  if (dmiText.includes('virtualbox') || dmiText.includes('innotek')) add('virtualbox', 'DMI mentions VirtualBox');
  if (dmiText.includes('parallels')) add('parallels', 'DMI mentions Parallels');
  if (dmiText.includes('xen') || String(sysHypervisor || '').includes('xen')) add('xen', 'Xen hypervisor signature');
  if (dmiText.includes('kvm') || dmiText.includes('qemu') ||
      cpuText.includes('qemu') || cpuText.includes('kvm')) add('kvm', 'QEMU/KVM signature');
  if (dmiText.includes('hyper-v') || dmiText.includes('microsoft corporation virtual machine') ||
      setupText.includes('hyper-v')) add('hyperv', 'Microsoft Hyper-V signature');
  if (dmiText.includes('bochs')) add('bochs', 'Bochs signature');
  if (cpu?.hasFlag?.('hypervisor')) add('hypervisor-flag', 'CPU reports the hypervisor flag');
  if (virtio) add('virtio', 'virtio devices are present');
  if (dmiText.includes('virtual machine') && evidence.length === 0) {
    add('vm', 'DMI product name is a generic virtual machine');
  }

  const priority = ['wsl', 'hyperv', 'vmware', 'virtualbox', 'parallels', 'xen',
    'kvm', 'bochs', 'virtio', 'vm', 'hypervisor-flag'];
  const specific = priority.find((kind) => evidence.some((e) => e.kind === kind));
  const kind = specific || (evidence.length ? 'vm' : 'bare-metal');
  const confidence = kind === 'wsl' || kind === 'vmware' || kind === 'virtualbox' ||
    kind === 'hyperv' ? 1 : (kind === 'bare-metal' ? 0.5 : 0.7);
  return {
    kind,
    hypervisor: kind === 'bare-metal' ? null : kind,
    confidence,
    evidence,
  };
}

/**
 * Container detection from cgroups, mounts and marker files. Containers are a
 * different claim from a VM: a container shares the kernel.
 */
export function detectContainer(input) {
  const { cgroup = '', mountInfo = '', env = {}, markers = {} } = input;
  /** @type {string[]} */
  const evidence = [];
  const text = `${cgroup}\n${mountInfo}`.toLowerCase();
  const kinds = [];
  if (markers.dockerenv) kinds.push('docker');
  if (markers.containerenv) kinds.push('podman');
  if (env.container) kinds.push(String(env.container));
  if (text.includes('/docker') || text.includes('docker-')) kinds.push('docker');
  if (text.includes('kubepods')) kinds.push('kubernetes');
  if (text.includes('lxc')) kinds.push('lxc');
  if (text.includes('libpod')) kinds.push('podman');
  if (text.includes('overlay')) evidence.push('overlay filesystem');
  for (const kind of kinds) if (!evidence.includes(kind)) evidence.push(kind);
  return {
    kind: kinds[0] || (evidence.length ? 'namespace' : null),
    evidence,
    detected: kinds.length > 0,
  };
}

/**
 * Windows `setupact.log` carries the firmware type, edition and virtualization
 * hints in plain text. The caller passes a bounded tail of the file.
 * @param {string} text
 */
export function parseSetupact(text) {
  const source = String(text || '');
  /** Last match wins: setupact.log appends one pass per setup stage. */
  const last = (re) => {
    let value = null;
    for (const match of source.matchAll(re)) {
      value = (match[1] || match[2] || '').trim();
    }
    return value;
  };
  const quotedProduct = last(/Product Name\s*=\s*'([^']+)'/gi);
  const boot = last(/Detected boot environment:\s*([^\r\n]+)/gi) ||
    last(/Firmware type:\s*([^\r\n]+)/gi) || last(/BootEnvironment:\s*([^\r\n]+)/gi);
  const arch = last(/Running architecture=([A-Za-z0-9_]+)/gi) ||
    last(/\bArch\s*=\s*([A-Za-z0-9_]+)/gi);
  const installation = last(/Installation Type\s*=\s*'([^']+)'/gi) ||
    last(/Installation Type\s*=\s*([^,\r\n]+)/gi) ||
    last(/InstallationType:\s*([^\r\n]+)/gi);
  const candidates = [
    [/\bhyper-v\b/, 'hyper-v'], [/\bvmware\b/, 'vmware'],
    [/\bvirtualbox\b/, 'virtualbox'], [/\bqemu\b/, 'qemu'],
    [/\bxen\b/, 'xen'], [/\bkvm\b/, 'kvm'], [/\bparallels\b/, 'parallels'],
    [/\bvirtual machine\b/, 'virtual machine'],
  ];
  // Package/FOD names mention every hypervisor vendor Windows ships a driver
  // for, so they are not evidence about this machine.
  const inventoryLine = /(package|fod|feature:|driverstore|component|servicing)/i;
  /** @type {string[]} */
  const hints = [];
  for (const line of source.split(/\r?\n/)) {
    if (inventoryLine.test(line)) continue;
    const lowerLine = line.toLowerCase();
    for (const [re, name] of candidates) {
      if (re.test(lowerLine) && !hints.includes(name)) hints.push(name);
    }
  }
  return {
    osVersion: last(/Host OS Version\s*\[\s*([0-9.]+)\s*\]/gi) ||
      last(/Target image information: OS Version=([0-9.]+)/gi) ||
      last(/OS Version\s*=\s*([0-9.]+)/gi) || last(/OSVersion:\s*([0-9.]+)/gi),
    productName: quotedProduct ||
      last(/Product Name\s*=\s*([^,\r\n]+)/gi) || last(/ProductName:\s*([^\r\n]+)/gi),
    edition: last(/Edition ID:\s*([A-Za-z0-9_]+)/gi) ||
      last(/Edition = '([^']+)'/gi) || last(/EditionID:\s*([^\r\n]+)/gi),
    architecture: arch,
    bootEnvironment: boot,
    installationType: installation,
    hypervisorHints: hints,
  };
}

const DRIVER_FAMILIES = [
  [/^basicdisplay/, 'microsoft-basic-display'],
  [/^displaymux/, 'display-mux'],
  [/^displayoverride/, 'display-override'],
  [/^display/, 'display'],
  [/^(monitor|displaymonitor)/, 'monitor'],
  [/^(nv_dispi|nvidia|nvlddmkm)/, 'nvidia-display'],
  [/^nvhda/, 'nvidia-audio'],
  [/^nv/, 'nvidia-other'],
  [/^(amdkmd|atikmdag|ati2mtag)/, 'amd-display'],
  [/^amd/, 'amd-chipset'],
  [/^(iigd|igdlh|igdkmd)/, 'intel-display'],
  [/^intel/, 'intel-other'],
  [/^(netw|wlan|iwl)/, 'intel-wifi'],
  [/^(rt[0-9]|netrt|realtek)/, 'realtek'],
  [/^(bcm|broadcom)/, 'broadcom'],
  [/^(qca|ath|qualcomm)/, 'qualcomm'],
  [/^(mtk|mediatek)/, 'mediatek'],
  [/^(hdaudio|hdaudbus)/, 'microsoft-hdaudio'],
  [/^(usb|usbhub|usbxhci)/, 'usb'],
  [/^(acpi|hda|pci)/, 'system'],
];

/**
 * Driver-store directory names are an honest inventory of the drivers Windows
 * installed (`nv_dispi.inf_amd64_...`, `iigd_dch.inf_...`). This is pure
 * directory naming, not a registry read.
 * @param {string[]} names
 */
export function classifyDriverStore(names) {
  /** @type {Record<string, number>} */
  const families = {};
  /** @type {string[]} */
  const samples = [];
  for (const name of names) {
    if (samples.length < 40) samples.push(name);
    const lower = name.toLowerCase();
    for (const [re, family] of DRIVER_FAMILIES) {
      if (re.test(lower)) {
        families[family] = (families[family] || 0) + 1;
        break;
      }
    }
  }
  return { total: names.length, families, samples };
}

/** Normalise a bare Windows path for the current adapter. */
export function toPosixWindowsPath(value) {
  return String(value || '').replace(/\\/g, '/');
}
