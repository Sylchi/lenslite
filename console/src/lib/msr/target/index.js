/**
 * Target registry.
 *
 * A target is data, not a branch. It records the architecture, OS/ABI, object
 * format, address model, preprocessor vocabulary, backend module and test
 * runner for one output. The CLI and tests resolve names through this table so
 * aliases (`arm64`, `wasm32-wasi-preview1`, ...) and new targets do not grow
 * another `if (arch === ...)` chain.
 *
 * The registry is a leaf module: it imports nothing from the backends. That
 * keeps it safe for the shared ELF writer, the preprocessor and the test
 * driver to share.
 */

export const DEFAULT_TARGET = 'x86_64';

/**
 * @typedef {Object} Target
 * @property {string} id            canonical id (`x86_64`, `wasm32-wasi`, ...)
 * @property {string} arch          instruction-set family
 * @property {'linux'|'freestanding'|'wasi'|'uefi'} os
 * @property {'elf'|'wasm'|'pe'|'llvm'|'ptx'|'spirv'} object
 * @property {'little'|'big'} endian
 * @property {number} addressBits   address space exposed to source
 * @property {number} wordBits     MIR value slot / C++ pointer layout size
 * @property {number} [elfMachine]  ELF e_machine
 * @property {number} [textBase]    first instruction vaddr
 * @property {Record<string,string>} macros  architecture predefined macros
 * @property {string} archMacro         canonical macro used by test sources
 * @property {string|null} astBackend   directory under lib/ for the AST path
 * @property {string|null} mirBackend   directory under lib/ for the MIR path
 * @property {string|null} [astBuilder] module under astBackend (default `build`)
 * @property {string|null} [mirBuilder] module under mirBackend (default `mirbuild`)
 * @property {number} [peMachine]      PE COFF machine value for object === 'pe'
 * @property {number} [imageBase]      preferred PE image base
 * @property {number} [textRva]        RVA of the first .text byte
 * @property {string|null} [oracle]     encoder cross-check tool
 * @property {{command: string, args?: string[]}|null} [runner]
 * @property {'owned'|'qemu'|null} [emulator] execution strategy used by tests
 * @property {string|null} [skipFlag]   MSR_* flag that disables execution
 * @property {boolean} [wasi]
 */

/**
 * @param {Target} spec
 * @returns {Target}
 */
function defineTarget(spec) {
  const required = [
    'id', 'arch', 'os', 'object', 'endian', 'addressBits', 'wordBits',
    'macros', 'astBackend', 'mirBackend',
  ];
  for (const key of required) {
    if (spec[key] === undefined || spec[key] === null) {
      // astBackend/mirBackend are allowed to be null, just not missing.
      if ((key === 'astBackend' || key === 'mirBackend') && spec[key] === null) continue;
      throw new Error(`target ${spec.id || '?'}: missing ${key}`);
    }
  }
  if (spec.object === 'elf' && !Number.isInteger(spec.elfMachine)) {
    throw new Error(`target ${spec.id}: ELF target needs elfMachine`);
  }
  if (spec.object === 'elf' && !Number.isInteger(spec.textBase)) {
    throw new Error(`target ${spec.id}: ELF target needs textBase`);
  }
  if (spec.object === 'pe' && !Number.isInteger(spec.peMachine)) {
    throw new Error(`target ${spec.id}: PE target needs peMachine`);
  }
  const out = { ...spec };
  if (out.astBackend && out.astBuilder === undefined) out.astBuilder = 'build';
  if (out.mirBackend && out.mirBuilder === undefined) out.mirBuilder = 'mirbuild';
  if (!out.astBackend) out.astBuilder = null;
  if (!out.mirBackend) out.mirBuilder = null;
  return Object.freeze({ ...out, macros: Object.freeze({ ...out.macros }) });
}

const NATIVE_MACROS = {
  x86_64: { __x86_64__: '1', __amd64__: '1', __SSE__: '1', __SSE2__: '1' },
  aarch64: { __aarch64__: '1', __ARM_ARCH: '8' },
  riscv64: {
    __riscv: '1', __riscv_xlen: '64', __riscv64: '1', __riscv_i: '1',
    __riscv_m: '1', __riscv_a: '1', __riscv_f: '1', __riscv_d: '1',
  },
};

const UEFI_MACROS = {
  x86_64: { ...NATIVE_MACROS.x86_64, __UEFI__: '1', __MSR_UEFI__: '1' },
  aarch64: { ...NATIVE_MACROS.aarch64, __UEFI__: '1', __MSR_UEFI__: '1' },
};

const PE_IMAGE_BASE = 0x140000000;
const PE_TEXT_RVA = 0x1000;

const WASM_MACROS = { __wasm32__: '1', __wasm__: '1' };

/** @type {Record<string, Target>} */
export const TARGETS = Object.freeze({
  x86_64: defineTarget({
    id: 'x86_64',
    arch: 'x86_64',
    os: 'linux',
    object: 'elf',
    endian: 'little',
    addressBits: 64,
    wordBits: 64,
    elfMachine: 62, // EM_X86_64
    textBase: 0x401000,
    macros: NATIVE_MACROS.x86_64,
    archMacro: '__x86_64__',
    astBackend: 'x86_64',
    mirBackend: 'x86_64',
    oracle: 'tools/verify-encodings.ms',
    runner: null,
    emulator: 'owned',
    skipFlag: 'SKIP_X86',
  }),

  aarch64: defineTarget({
    id: 'aarch64',
    arch: 'aarch64',
    os: 'linux',
    object: 'elf',
    endian: 'little',
    addressBits: 64,
    wordBits: 64,
    elfMachine: 183, // EM_AARCH64
    textBase: 0x401000,
    macros: NATIVE_MACROS.aarch64,
    archMacro: '__aarch64__',
    astBackend: 'a64',
    mirBackend: 'a64',
    oracle: 'tools/verify-encodings.ms',
    runner: { command: 'qemu-aarch64', args: [] },
    emulator: 'owned',
    skipFlag: 'SKIP_QEMU',
  }),

  'x86_64-uefi': defineTarget({
    id: 'x86_64-uefi',
    arch: 'x86_64',
    os: 'uefi',
    object: 'pe',
    endian: 'little',
    addressBits: 64,
    wordBits: 64,
    peMachine: 0x8664, // IMAGE_FILE_MACHINE_AMD64
    imageBase: PE_IMAGE_BASE,
    textRva: PE_TEXT_RVA,
    textBase: PE_IMAGE_BASE + PE_TEXT_RVA,
    macros: UEFI_MACROS.x86_64,
    archMacro: '__x86_64__',
    astBackend: 'x86_64',
    astBuilder: 'uefibuild',
    mirBackend: 'x86_64',
    mirBuilder: 'uefimirbuild',
    oracle: 'tools/verify-encodings.ms',
    runner: null,
    skipFlag: 'SKIP_UEFI',
  }),

  'aarch64-uefi': defineTarget({
    id: 'aarch64-uefi',
    arch: 'aarch64',
    os: 'uefi',
    object: 'pe',
    endian: 'little',
    addressBits: 64,
    wordBits: 64,
    peMachine: 0xaa64, // IMAGE_FILE_MACHINE_ARM64
    imageBase: PE_IMAGE_BASE,
    textRva: PE_TEXT_RVA,
    textBase: PE_IMAGE_BASE + PE_TEXT_RVA,
    macros: UEFI_MACROS.aarch64,
    archMacro: '__aarch64__',
    astBackend: 'a64',
    astBuilder: 'uefibuild',
    mirBackend: 'a64',
    mirBuilder: 'uefimirbuild',
    oracle: 'tools/verify-encodings.ms',
    runner: null,
    skipFlag: 'SKIP_UEFI',
  }),

  riscv64: defineTarget({
    id: 'riscv64',
    arch: 'riscv64',
    os: 'linux',
    object: 'elf',
    endian: 'little',
    addressBits: 64,
    wordBits: 64,
    elfMachine: 243, // EM_RISCV
    textBase: 0x401000,
    macros: NATIVE_MACROS.riscv64,
    archMacro: '__riscv',
    // The RISC-V backend is MIR-only for now; `msr build` selects MIR
    // automatically when a target has no AST backend.
    astBackend: null,
    mirBackend: 'riscv',
    oracle: 'tools/verify-encodings.ms',
    runner: { command: 'qemu-riscv64', args: [] },
    emulator: 'owned',
    skipFlag: 'SKIP_QEMU',
  }),

  wasm32: defineTarget({
    id: 'wasm32',
    arch: 'wasm32',
    os: 'freestanding',
    object: 'wasm',
    endian: 'little',
    // Addresses are zero-extended 32-bit; MIR slots and the C++ pointer layout
    // are still word-sized today, so source pointer sizes stay 64-bit until the
    // data-model pass lands.
    addressBits: 32,
    wordBits: 64,
    macros: WASM_MACROS,
    archMacro: '__wasm32__',
    astBackend: null,
    mirBackend: 'wasm',
    runner: null,
    skipFlag: null,
  }),

  'wasm32-wasi': defineTarget({
    id: 'wasm32-wasi',
    arch: 'wasm32',
    os: 'wasi',
    object: 'wasm',
    endian: 'little',
    addressBits: 32,
    wordBits: 64,
    macros: WASM_MACROS,
    archMacro: '__wasm32__',
    astBackend: null,
    mirBackend: 'wasm',
    runner: null,
    skipFlag: null,
    wasi: true,
  }),

  // Portable IR outputs. These consume the shared MIR and emit a module that
  // another consumer (an LLVM tool, a GPU driver) can consume. They are not
  // executables, so there is no text base or ELF machine value. Nothing here
  // executes a binary; tests validate the module structurally and fall back to
  // external validators when present.

  llvm: defineTarget({
    id: 'llvm',
    arch: 'llvm64',
    os: 'freestanding',
    object: 'llvm',
    endian: 'little',
    addressBits: 64,
    wordBits: 64,
    macros: {},
    astBackend: null,
    mirBackend: 'llvm',
    runner: null,
    skipFlag: null,
  }),

  ptx: defineTarget({
    id: 'ptx',
    arch: 'nvptx',
    os: 'freestanding',
    object: 'ptx',
    endian: 'little',
    addressBits: 64,
    wordBits: 64,
    macros: { __nvptx__: '1', __CUDA_ARCH__: '700' },
    archMacro: '__nvptx__',
    astBackend: null,
    mirBackend: 'ptx',
    runner: null,
    skipFlag: null,
  }),

  spirv: defineTarget({
    id: 'spirv',
    arch: 'spirv64',
    os: 'freestanding',
    object: 'spirv',
    endian: 'little',
    addressBits: 64,
    wordBits: 64,
    macros: { __spirv__: '1' },
    archMacro: '__spirv__',
    astBackend: null,
    mirBackend: 'spirv',
    runner: null,
    skipFlag: null,
  }),
});

/** Accepted spellings for each canonical target. */
const ALIASES = Object.freeze({
  'x86_64': 'x86_64',
  'x86-64': 'x86_64',
  amd64: 'x86_64',
  x64: 'x86_64',
  aarch64: 'aarch64',
  arm64: 'aarch64',
  'arm64-v8a': 'aarch64',
  riscv64: 'riscv64',
  riscv: 'riscv64',
  'risc-v': 'riscv64',
  'riscv64gc': 'riscv64',
  rv64: 'riscv64',
  rv64gc: 'riscv64',
  uefi: 'x86_64-uefi',
  'x86_64-uefi': 'x86_64-uefi',
  'x86-64-uefi': 'x86_64-uefi',
  'x64-uefi': 'x86_64-uefi',
  'uefi-x86_64': 'x86_64-uefi',
  'aarch64-uefi': 'aarch64-uefi',
  'arm64-uefi': 'aarch64-uefi',
  'uefi-aarch64': 'aarch64-uefi',
  'uefi-arm64': 'aarch64-uefi',
  wasm: 'wasm32',
  wasm32: 'wasm32',
  'wasm32-unknown-unknown': 'wasm32',
  'wasm32-wasi': 'wasm32-wasi',
  'wasm32-wasip1': 'wasm32-wasi',
  'wasm32-wasi-preview1': 'wasm32-wasi',
  ll: 'llvm',
  llvm: 'llvm',
  'llvm-ir': 'llvm',
  ptx: 'ptx',
  nvptx: 'ptx',
  cuda: 'ptx',
  spirv: 'spirv',
  spv: 'spirv',
  'spir-v': 'spirv',
});

/**
 * Resolve a target id or alias. Missing names use {@link DEFAULT_TARGET}.
 * Throws with the known spellings for an unknown name, so CLI errors are useful
 * without a second list in `main.ms`.
 *
 * @param {string} [name]
 * @returns {Target}
 */
export function resolveTarget(name) {
  const key = String(name ?? DEFAULT_TARGET).trim().toLowerCase();
  if (!key) return TARGETS[DEFAULT_TARGET];
  const id = ALIASES[key];
  if (id) return TARGETS[id];
  const known = [...new Set([...Object.keys(TARGETS), ...Object.keys(ALIASES)])].sort().join(', ');
  throw new Error(`unknown target: ${name} (known: ${known})`);
}

/** All canonical targets, in registry order. @returns {Target[]} */
export function listTargets() {
  return Object.values(TARGETS);
}
