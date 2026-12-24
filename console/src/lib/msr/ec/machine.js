/**
 * x86 machine code for the Framework 13 keyboard-backlight command.
 *
 * There is no driver here and no OS call that knows what an EC is. The whole
 * transaction is the instruction sequence a driver would issue: `out`/`in`
 * against the 16-bit port space, with the 256-byte command packet moved through
 * the MEC LPC window. Three encodings of the same sequence are produced:
 *
 *   lm64   Linux process, ring 3 with IOPL 3 (`iopl(3)`); flat 64-bit code
 *   uefi   PE32+ EFI application; runs at ring 0 from firmware, no OS at all
 *   rm16   16-bit real mode; a 512-byte boot sector using absolute addressing
 *
 * The sequence, in order (ports from the command definitions):
 *
 *   1. probe the MEC memory map for the "EC" identity at 0x100
 *   2. wait for the command interface to be idle (0x204 & 0x06 == 0)
 *   3. burst-write the 9-byte version-3 request packet at 0x800
 *   4. write 0xDA to 0x204 to trigger the command
 *   5. wait again, then read the status byte at 0x200 (0 = success)
 *   6. burst-read the 8-byte response header at 0x800 and check version/result
 *
 * Bytes are emitted directly; labels and data references are patched after
 * layout so the code is position-correct for each container.
 */

import {
  EC_CMD_PWM_SET_KEYBOARD_BACKLIGHT,
  HOST_ARGS,
  MEC_ADDR,
  MEC_DATA0,
  MEC_DATA2,
  MEC_MEMMAP_OFFSET,
  MEMMAP_ID,
  PROTOCOL_3,
  decodeResponseHeader,
  mecBurstAddress,
  mecByteAddress,
  packRequest,
  packSetKeyboardBacklight,
  toWordWrites,
} from './host.js';

/** Byte offsets inside the emitted data block. */
export const DATA_LAYOUT = Object.freeze({
  packet: 0,
  response: 16,
  ok: 32,
  noEc: 35,
  denied: 38,
  failed: 41,
  timeout: 44,
  // UTF-16 console strings for the firmware build (each slot is 16 bytes).
  uiBanner: 64,
  uiOk: 80,
  uiNoEc: 96,
  uiFailed: 112,
  uiTimeout: 128,
  total: 144,
});

/** Firmware console strings, UTF-16LE, NUL-terminated. */
const UI_MSG = Object.freeze({
  uiBanner: ['msr ec\r\n', DATA_LAYOUT.uiBanner],
  uiOk: ['ok\r\n', DATA_LAYOUT.uiOk],
  uiNoEc: ['noec\r\n', DATA_LAYOUT.uiNoEc],
  uiFailed: ['er\r\n', DATA_LAYOUT.uiFailed],
  uiTimeout: ['to\r\n', DATA_LAYOUT.uiTimeout],
});

const MSG = Object.freeze({
  ok: ['ok\n', DATA_LAYOUT.ok],
  noEc: ['no\n', DATA_LAYOUT.noEc],
  denied: ['dn\n', DATA_LAYOUT.denied],
  failed: ['er\n', DATA_LAYOUT.failed],
  timeout: ['to\n', DATA_LAYOUT.timeout],
});

const align = (n, a) => (n + a - 1) & ~(a - 1);

/** Byte stream with labels, short-branch fixups and data references. */
class Blob {
  constructor() {
    this.bytes = [];
    /** Displacement width for near jumps: 4 in long mode, 2 in real mode. */
    this.relWidth = 4;
    /** How data pointers are materialised: absolute (ELF) or RIP-relative (PE). */
    this.dataMode = 'abs';
    this.labels = new Map();
    this.branchFix = [];
    /** @type {{at: number, offset: number}[]} rip/abs data pointer sites */
    this.dataFix = [];
  }

  u8(...vs) { for (const v of vs) this.bytes.push(v & 0xff); }
  u16(v) { this.u8(v); this.u8(v >>> 8); }
  u32(v) { this.u16(v); this.u16(v >>> 16); }

  label(name) {
    if (this.labels.has(name)) throw new Error(`duplicate label ${name}`);
    this.labels.set(name, this.bytes.length);
  }

  /** Emit a rel8 jump, or a rel32 form when the target may be far away. */
  jcc(opcode, label, wide = false) {
    if (!wide) {
      this.u8(opcode);
      this.branchFix.push({ at: this.bytes.length, label });
      this.u8(0);
      return;
    }
    if (opcode === 0xeb) this.u8(0xe9);
    else this.u8(0x0f, opcode + 0x10);
    this.branchFix.push({ at: this.bytes.length, label, wide: true, width: this.relWidth });
    for (let i = 0; i < this.relWidth; i++) this.u8(0);
  }

  call(label) {
    this.u8(0xe8);
    this.branchFix.push({ at: this.bytes.length, label, wide: true, width: this.relWidth });
    for (let i = 0; i < this.relWidth; i++) this.u8(0);
  }

  /** `lea rsi, [rip + disp32]` pointing at `offset` inside the data block. */
  leaData(offset) {
    this.u8(0x48, 0x8d, 0x35);
    this.dataFix.push({ at: this.bytes.length, offset, kind: 'rip' });
    this.u32(0);
  }

  /** `mov si, imm16` absolute data address (real mode only). */
  movSiData(offset) {
    this.u8(0xbe);
    this.dataFix.push({ at: this.bytes.length, offset, kind: 'abs16' });
    this.u16(0);
  }

  /** `lea rdi, [rip + disp32]` pointing at `offset` inside the data block. */
  leaDataRdi(offset) {
    this.u8(0x48, 0x8d, 0x3d);
    this.dataFix.push({ at: this.bytes.length, offset, kind: 'rip' });
    this.u32(0);
  }

  /** Load a data pointer the way the container needs it. */
  loadData(offset) {
    if (this.dataMode === 'rip') this.leaData(offset);
    else this.movEsiData(offset);
  }

  /** `mov esi, imm32` absolute data address (flat 64-bit only). */
  movEsiData(offset) {
    this.u8(0xbe);
    this.dataFix.push({ at: this.bytes.length, offset, kind: 'abs32' });
    this.u32(0);
  }

  /** Resolve branches and data references once layout is known. */
  resolve({ textBase, dataBase }) {
    for (const fix of this.branchFix) {
      const target = this.labels.get(fix.label);
      if (target === undefined) throw new Error(`undefined label ${fix.label}`);
      if (fix.wide) {
        const width = fix.width || 4;
        const delta = target - (fix.at + width);
        for (let i = 0; i < width; i++) this.bytes[fix.at + i] = (delta >> (8 * i)) & 0xff;
      } else {
        const delta = target - (fix.at + 1);
        if (delta < -128 || delta > 127) {
          throw new Error(`short branch to ${fix.label} is out of range (${delta})`);
        }
        this.bytes[fix.at] = delta & 0xff;
      }
    }
    for (const fix of this.dataFix) {
      const address = dataBase + fix.offset;
      if (fix.kind === 'rip') {
        const nextIp = textBase + fix.at + 4;
        const delta = address - nextIp;
        this.bytes[fix.at] = delta & 0xff;
        this.bytes[fix.at + 1] = (delta >> 8) & 0xff;
        this.bytes[fix.at + 2] = (delta >> 16) & 0xff;
        this.bytes[fix.at + 3] = (delta >>> 24) & 0xff;
      } else if (fix.kind === 'abs32') {
        this.bytes[fix.at] = address & 0xff;
        this.bytes[fix.at + 1] = (address >> 8) & 0xff;
        this.bytes[fix.at + 2] = (address >> 16) & 0xff;
        this.bytes[fix.at + 3] = (address >>> 24) & 0xff;
      } else {
        if (address > 0xffff) throw new Error(`real-mode data address 0x${address.toString(16)} above 64 KiB`);
        this.bytes[fix.at] = address & 0xff;
        this.bytes[fix.at + 1] = (address >>> 8) & 0xff;
      }
    }
    return Uint8Array.from(this.bytes);
  }
}

/** Data block: the request packet, a response scratch area, and result strings. */
export function buildData(percent) {
  const data = new Uint8Array(DATA_LAYOUT.total);
  const packet = packRequest({
    command: EC_CMD_PWM_SET_KEYBOARD_BACKLIGHT,
    data: packSetKeyboardBacklight(percent),
  });
  data.set(packet, DATA_LAYOUT.packet);
  for (const [text, offset] of Object.values(MSG)) {
    for (let i = 0; i < text.length; i++) data[offset + i] = text.charCodeAt(i);
  }
  for (const [text, offset] of Object.values(UI_MSG)) {
    for (let i = 0; i < text.length; i++) {
      data[offset + i * 2] = text.charCodeAt(i) & 0xff;
      data[offset + i * 2 + 1] = (text.charCodeAt(i) >> 8) & 0xff;
    }
  }
  return data;
}

/** Number of bytes a request packet occupies for `percent`. */
export function packetBytes(percent) {
  return packRequest({
    command: EC_CMD_PWM_SET_KEYBOARD_BACKLIGHT,
    data: packSetKeyboardBacklight(percent),
  }).length;
}

// ---------------------------------------------------------------------------
// 64-bit encoding (Linux with IOPL 3, and UEFI with no syscalls)
// ---------------------------------------------------------------------------

/** Long-mode opcodes shared by the Linux and UEFI variants. */
class Lm64 extends Blob {
  movEax(v) { this.u8(0xb8); this.u32(v); }
  movEcx(v) { this.u8(0xb9); this.u32(v); }
  movEdi(v) { this.u8(0xbf); this.u32(v); }
  movEsi(v) { this.u8(0xbe); this.u32(v); }
  movEdxImm(v) { this.u8(0xba); this.u32(v); }
  movDx(v) { this.u8(0x66, 0xba); this.u16(v); }
  movAx(v) { this.u8(0x66, 0xb8); this.u16(v); }
  movAl(v) { this.u8(0xb0); this.u8(v); }
  inAlDx() { this.u8(0xec); }
  inAxDx() { this.u8(0x66, 0xed); }
  outDxAl() { this.u8(0xee); }
  outDxAx() { this.u8(0x66, 0xef); }
  testAlImm(v) { this.u8(0xa8); this.u8(v); }
  testAlAl() { this.u8(0x84, 0xc0); }
  testEaxEax() { this.u8(0x85, 0xc0); }
  cmpAlImm(v) { this.u8(0x3c); this.u8(v); }
  cmpByteEsiDispImm(disp, v) { this.u8(0x80, 0x7e, disp & 0xff, v & 0xff); }
  subEcxImm8(v) { this.u8(0x83, 0xe9); this.u8(v); }
  movAxEsiDisp(disp) { this.u8(0x66, 0x8b, 0x46, disp & 0xff); }
  movEsiDispAx(disp) { this.u8(0x66, 0x89, 0x46, disp & 0xff); }
  movAlEsiDisp(disp) { this.u8(0x8a, 0x46, disp & 0xff); }
  movEsiDispAl(disp) { this.u8(0x88, 0x46, disp & 0xff); }
  syscall() { this.u8(0x0f, 0x05); }
  ret() { this.u8(0xc3); }
  hlt() { this.u8(0xf4); }
}

/** Wait for the command interface, with a bounded retry count. */
function emitWait(body, onTimeout) {
  body.label('wait');
  body.movEcx(0x20000);
  body.label('wait_loop');
  body.movDx(0x204);
  body.inAlDx();
  body.testAlImm(0x06);
  body.jcc(0x74, 'wait_done'); // jz
  body.subEcxImm8(1);
  body.jcc(0x75, 'wait_loop'); // jnz
  onTimeout();
  body.label('wait_done');
  body.ret();
}

/** Write the 9-byte packet at EC 0x800 through the MEC burst window. */
function emitPacketWrite(body, percent) {
  const packet = packRequest({
    command: EC_CMD_PWM_SET_KEYBOARD_BACKLIGHT,
    data: packSetKeyboardBacklight(percent),
  });
  const words = toWordWrites(packet);
  body.loadData(DATA_LAYOUT.packet);
  body.movDx(MEC_ADDR);
  body.movAx(mecBurstAddress(HOST_ARGS));
  body.outDxAx();
  body.movDx(MEC_DATA0);
  body.movAxEsiDisp(0);
  body.outDxAx();
  body.movAxEsiDisp(2);
  body.outDxAx();
  body.movDx(MEC_DATA2);
  body.movAxEsiDisp(4);
  body.outDxAx();
  body.movAxEsiDisp(6);
  body.outDxAx();
  // Tail byte at 0x808, byte access, lands in data register 0.
  body.movDx(MEC_ADDR);
  body.movAx(mecByteAddress(HOST_ARGS + 8));
  body.outDxAx();
  body.movDx(MEC_DATA0);
  body.movAlEsiDisp(8);
  body.outDxAl();
  return { packet, words };
}

/** Read the 8-byte response header from EC 0x800. */
function emitResponseRead(body) {
  body.movDx(MEC_ADDR);
  body.movAx(mecBurstAddress(HOST_ARGS));
  body.outDxAx();
  body.movDx(MEC_DATA0);
  body.inAxDx();
  body.movEsiDispAx(DATA_LAYOUT.response);
  body.inAxDx();
  body.movEsiDispAx(DATA_LAYOUT.response + 2);
  body.movDx(MEC_DATA2);
  body.inAxDx();
  body.movEsiDispAx(DATA_LAYOUT.response + 4);
  body.inAxDx();
  body.movEsiDispAx(DATA_LAYOUT.response + 6);
}

/** Probe the two-byte "EC" identity in the MEC memory map. */
function emitProbe(body) {
  body.movDx(MEC_ADDR);
  body.movAx(mecByteAddress(MEC_MEMMAP_OFFSET + MEMMAP_ID));
  body.outDxAx();
  body.movDx(MEC_DATA0);
  body.inAlDx();
  body.cmpAlImm(0x45); // 'E'
  body.jcc(0x75, 'no_ec', true);
  body.movDx(MEC_DATA0 + 1);
  body.inAlDx();
  body.cmpAlImm(0x43); // 'C'
  body.jcc(0x75, 'no_ec', true);
}

/**
 * Emit the Linux long-mode program.
 *
 * Syscalls: `iopl(3)` (172) to gain port access at ring 3, `write(2)` for the
 * one result line, `exit(2)`. The EC transaction itself is pure `in`/`out`.
 *
 * @param {{percent: number, textBase: number, dataBase: number}} cfg
 * @returns {Uint8Array}
 */
export function emitLinuxEcBacklight({ percent, textBase, dataBase }) {
  const body = new Lm64();
  const msg = (name, code) => {
    body.movEdi(1);
    body.movEsiData(MSG[name][1]);
    body.movEdxImm(3);
    body.movEax(1);
    body.syscall();
    body.movEdi(code);
    body.movEax(60);
    body.syscall();
    body.hlt();
  };

  body.label('entry');
  // ioperm(0x200, 8, 1) and ioperm(0x800, 10, 1): grant exactly the ports the
  // transaction touches. This is the same pair the Linux driver requests.
  for (const [from, count] of [[0x200, 8], [0x800, 10]]) {
    body.movEdi(from);
    body.movEsi(count);
    body.movEdxImm(1);
    body.movEax(173); // ioperm
    body.syscall();
    body.testEaxEax();
    body.jcc(0x78, 'denied', true); // js
  }
  emitProbe(body);
  body.call('wait');
  emitPacketWrite(body, percent);
  body.movDx(0x204);
  body.movAl(PROTOCOL_3);
  body.outDxAl();
  body.call('wait');
  body.movDx(0x200);
  body.inAlDx();
  body.testAlAl();
  body.jcc(0x75, 'failed', true);
  emitResponseRead(body);
  body.cmpByteEsiDispImm(DATA_LAYOUT.response, 3);
  body.jcc(0x75, 'failed', true);
  body.cmpByteEsiDispImm(DATA_LAYOUT.response + 2, 0);
  body.jcc(0x75, 'failed', true);
  body.cmpByteEsiDispImm(DATA_LAYOUT.response + 3, 0);
  body.jcc(0x75, 'failed', true);
  msg('ok', 0);

  body.label('no_ec');
  msg('noEc', 3);
  body.label('denied');
  msg('denied', 4);
  body.label('failed');
  msg('failed', 2);

  emitWait(body, () => msg('timeout', 5));
  return body.resolve({ textBase, dataBase });
}

/**
 * Emit the same transaction for a PE32+ EFI application.
 *
 * The image is entered by firmware at ring 0, so no privilege syscall is
 * needed and there is no output: `ret` returns to the loader, which unloads
 * the image. The exit status is left in `eax` (0 on success) for an optional
 * UEFI shell caller.
 *
 * @param {{percent: number, textBase: number, dataBase: number}} cfg
 * @returns {Uint8Array}
 */
export function emitUefiEcBacklight({ percent, textBase, dataBase }) {
  const body = new Lm64();
  body.dataMode = 'rip'; // the firmware may load the image anywhere
  const print = (label) => {
    body.leaDataRdi(UI_MSG[label][1]);
    body.call('print');
  };

  body.label('entry');
  body.u8(0x53, 0x56, 0x57);           // push rbx, rsi, rdi (Microsoft x64 ABI)
  body.u8(0x48, 0x83, 0xec, 0x20);     // sub rsp, 32 (shadow space, 16-byte aligned)
  body.u8(0x48, 0x89, 0xd3);           // mov rbx, rdx — EFI_SYSTEM_TABLE
  print('uiBanner');

  // ---- MEC window: identity at EC 0x100, reached through 0x802/0x804 ----
  body.movDx(MEC_ADDR);
  body.movAx(mecByteAddress(MEC_MEMMAP_OFFSET + MEMMAP_ID));
  body.outDxAx();
  body.movDx(MEC_DATA0);
  body.inAlDx();
  body.cmpAlImm(0x45);
  body.jcc(0x75, 'probe_direct', true);
  body.movDx(MEC_DATA0 + 1);
  body.inAlDx();
  body.cmpAlImm(0x43);
  body.jcc(0x75, 'probe_direct', true);

  body.call('wait');
  emitPacketWrite(body, percent);
  body.movDx(0x204);
  body.movAl(PROTOCOL_3);
  body.outDxAl();
  body.call('wait');
  body.movDx(0x200);
  body.inAlDx();
  body.testAlAl();
  body.jcc(0x75, 'failed', true);
  emitResponseRead(body);
  body.cmpByteEsiDispImm(DATA_LAYOUT.response, 3);
  body.jcc(0x75, 'failed', true);
  body.cmpByteEsiDispImm(DATA_LAYOUT.response + 2, 0);
  body.jcc(0x75, 'failed', true);
  body.cmpByteEsiDispImm(DATA_LAYOUT.response + 3, 0);
  body.jcc(0x75, 'failed', true);
  body.jcc(0xeb, 'ok', true);

  // ---- Legacy window: packet and memory map sit directly in port space ----
  body.label('probe_direct');
  body.movDx(0x900);
  body.inAlDx();
  body.cmpAlImm(0x45);
  body.jcc(0x75, 'no_ec', true);
  body.movDx(0x901);
  body.inAlDx();
  body.cmpAlImm(0x43);
  body.jcc(0x75, 'no_ec', true);

  body.call('wait');
  for (let i = 0; i < 9; i++) {
    body.movDx(HOST_ARGS + i);
    body.movAlEsiDisp(i);
    body.outDxAl();
  }
  body.movDx(0x204);
  body.movAl(PROTOCOL_3);
  body.outDxAl();
  body.call('wait');
  body.movDx(0x200);
  body.inAlDx();
  body.testAlAl();
  body.jcc(0x75, 'failed', true);
  for (let i = 0; i < 8; i++) {
    body.movDx(HOST_ARGS + i);
    body.inAlDx();
    body.movEsiDispAl(DATA_LAYOUT.response + i);
  }
  body.cmpByteEsiDispImm(DATA_LAYOUT.response, 3);
  body.jcc(0x75, 'failed', true);
  body.cmpByteEsiDispImm(DATA_LAYOUT.response + 2, 0);
  body.jcc(0x75, 'failed', true);
  body.cmpByteEsiDispImm(DATA_LAYOUT.response + 3, 0);
  body.jcc(0x75, 'failed', true);

  body.label('ok');
  print('uiOk');
  body.movEax(0);
  body.jcc(0xeb, 'done', true);

  body.label('no_ec');
  print('uiNoEc');
  body.movEax(3);
  body.jcc(0xeb, 'done', true);

  body.label('failed');
  print('uiFailed');
  body.movEax(2);
  body.jcc(0xeb, 'done', true);

  body.label('done');
  body.u8(0x48, 0x83, 0xc4, 0x20);     // add rsp, 32
  body.u8(0x5f, 0x5e, 0x5b);           // pop rdi, rsi, rbx
  body.ret();

  // ConOut->OutputString(ConOut, rdi). MS x64: rcx = This, rdx = string.
  body.label('print');
  body.u8(0x48, 0x8b, 0x43, 0x40);     // mov rax, [rbx + 64]  (SystemTable->ConOut)
  body.u8(0x48, 0x89, 0xc1);           // mov rcx, rax
  body.u8(0x48, 0x89, 0xfa);           // mov rdx, rdi
  body.u8(0x48, 0x83, 0xec, 0x28);     // sub rsp, 40
  body.u8(0xff, 0x50, 0x08);           // call qword [rax + 8]  (OutputString)
  body.u8(0x48, 0x83, 0xc4, 0x28);     // add rsp, 40
  body.ret();

  emitWait(body, () => {
    print('uiTimeout');
    body.movEax(5);
    body.jcc(0xeb, 'done', true);
  });
  return body.resolve({ textBase, dataBase });
}

// ---------------------------------------------------------------------------
// 16-bit real mode
// ---------------------------------------------------------------------------

/** Real-mode opcodes: 16-bit addressing, absolute data offsets. */
class Rm16 extends Blob {
  constructor() {
    super();
    this.relWidth = 2;
  }

  movAx(v) { this.u8(0xb8); this.u16(v); }
  movDx(v) { this.u8(0xba); this.u16(v); }
  movAl(v) { this.u8(0xb0); this.u8(v); }
  movAh(v) { this.u8(0xb4); this.u8(v); }
  movCx(v) { this.u8(0xb9); this.u16(v); }
  movDsAx() { this.u8(0x8e, 0xd8); }
  movEsAx() { this.u8(0x8e, 0xc0); }
  xorAxAx() { this.u8(0x31, 0xc0); }
  inAlDx() { this.u8(0xec); }
  inAxDx() { this.u8(0xed); }
  outDxAl() { this.u8(0xee); }
  outDxAx() { this.u8(0xef); }
  cmpAlImm(v) { this.u8(0x3c); this.u8(v); }
  testAlImm(v) { this.u8(0xa8); this.u8(v); }
  testAlAl() { this.u8(0x84, 0xc0); }
  cmpSiDispImm(disp, v) { this.u8(0x80, 0x7c, disp & 0xff, v & 0xff); }
  subCxImm8(v) { this.u8(0x83, 0xe9); this.u8(v); }
  movAxSiDisp(disp) { this.u8(0x8b, 0x44, disp & 0xff); }
  movSiDispAx(disp) { this.u8(0x89, 0x44, disp & 0xff); }
  movAlSiDisp(disp) { this.u8(0x8a, 0x44, disp & 0xff); }
  lodsb() { this.u8(0xac); }
  loop(label) { this.u8(0xe2); this.branchFix.push({ at: this.bytes.length, label }); this.u8(0); }
  int(n) { this.u8(0xcd); this.u8(n); }
  hlt() { this.u8(0xf4); }
  ret() { this.u8(0xc3); }
  /** Far jump to 0:0x7c00 so CS is normalised before anything else. */
  jumpReset() { this.u8(0xea); this.u16(0x7c00); this.u16(0x0000); }
}

/** Print a NUL-free string with the firmware teletype service. */
function emitPrint(body, label, length) {
  body.movSiData(MSG[label][1]);
  body.movCx(length);
  body.label(`print_${label}`);
  body.lodsb();
  body.movAh(0x0e);
  body.int(0x10);
  body.loop(`print_${label}`);
}

function emitRm16Wait(body, onTimeout) {
  body.label('wait');
  body.movCx(0x8000);
  body.label('wait_loop');
  body.movDx(0x204);
  body.inAlDx();
  body.testAlImm(0x06);
  body.jcc(0x74, 'wait_done');
  body.subCxImm8(1);
  body.jcc(0x75, 'wait_loop');
  onTimeout();
  body.label('wait_done');
  body.ret();
}

/**
 * Emit a 512-byte real-mode boot sector that sets the backlight and halts.
 *
 * The sector is loaded by firmware at 0x7c00; the first instruction far-jumps
 * to 0:0x7c00 so the segment registers can be flattened and every data
 * reference is a plain 16-bit offset.
 *
 * @param {{percent: number}} cfg
 * @returns {Uint8Array} 512 bytes, ending in 0x55 0xaa
 */
export function emitRealModeEcBacklight({ percent }) {
  const ORIGIN = 0x7c00;
  const body = new Rm16();
  const packet = packRequest({
    command: EC_CMD_PWM_SET_KEYBOARD_BACKLIGHT,
    data: packSetKeyboardBacklight(percent),
  });
  const msg = (label, len) => {
    emitPrint(body, label, len);
    body.jcc(0xeb, 'halt', true);
  };

  body.jumpReset();
  body.xorAxAx();
  body.movDsAx();
  body.movEsAx();
  emitProbe(body);
  body.call('wait');
  body.movSiData(DATA_LAYOUT.packet);
  body.movDx(MEC_ADDR);
  body.movAx(mecBurstAddress(HOST_ARGS));
  body.outDxAx();
  body.movDx(MEC_DATA0);
  body.movAxSiDisp(0);
  body.outDxAx();
  body.movAxSiDisp(2);
  body.outDxAx();
  body.movDx(MEC_DATA2);
  body.movAxSiDisp(4);
  body.outDxAx();
  body.movAxSiDisp(6);
  body.outDxAx();
  body.movDx(MEC_ADDR);
  body.movAx(mecByteAddress(HOST_ARGS + 8));
  body.outDxAx();
  body.movDx(MEC_DATA0);
  body.movAlSiDisp(8);
  body.outDxAl();
  body.movDx(0x204);
  body.movAl(PROTOCOL_3);
  body.outDxAl();
  body.call('wait');
  body.movDx(0x200);
  body.inAlDx();
  body.testAlAl();
  body.jcc(0x75, 'failed', true);
  body.movDx(MEC_ADDR);
  body.movAx(mecBurstAddress(HOST_ARGS));
  body.outDxAx();
  body.movDx(MEC_DATA0);
  body.inAxDx();
  body.movSiDispAx(DATA_LAYOUT.response);
  body.inAxDx();
  body.movSiDispAx(DATA_LAYOUT.response + 2);
  body.movDx(MEC_DATA2);
  body.inAxDx();
  body.movSiDispAx(DATA_LAYOUT.response + 4);
  body.inAxDx();
  body.movSiDispAx(DATA_LAYOUT.response + 6);
  body.cmpSiDispImm(DATA_LAYOUT.response, 3);
  body.jcc(0x75, 'failed', true);
  body.cmpSiDispImm(DATA_LAYOUT.response + 2, 0);
  body.jcc(0x75, 'failed', true);
  body.cmpSiDispImm(DATA_LAYOUT.response + 3, 0);
  body.jcc(0x75, 'failed', true);
  msg('ok', 2);

  body.label('no_ec');
  msg('noEc', 2);
  body.label('failed');
  msg('failed', 2);
  emitRm16Wait(body, () => msg('timeout', 2));

  body.label('halt');
  body.hlt();
  body.jcc(0xeb, 'halt', true);

  // Data follows the code; both live inside the 512-byte sector.
  body.label('data');
  const dataBase = ORIGIN + body.bytes.length;
  const data = buildData(percent);
  const code = body.resolve({ textBase: ORIGIN, dataBase });
  const sector = new Uint8Array(512).fill(0);
  if (code.length + data.length > 510) throw new Error('boot sector overflow');
  sector.set(code, 0);
  sector.set(data, code.length);
  sector[510] = 0x55;
  sector[511] = 0xaa;
  if (packet.length !== 9) throw new Error(`unexpected packet length ${packet.length}`);
  return sector;
}

/** Layout data address for a flat image whose text starts at `textBase`. */
export function flatDataBase(textBase, textLength, textOffset = 0) {
  return align(textOffset + textLength, 0x1000) + (textBase - textOffset);
}

/** Re-export so callers can verify the header the code checks. */
export function responseFrom(data) {
  return decodeResponseHeader(data.subarray(DATA_LAYOUT.response, DATA_LAYOUT.response + 8));
}
