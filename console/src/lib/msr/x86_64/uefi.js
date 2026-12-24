/**
 * UEFI Boot Services host primitives for the x86_64 freestanding runtime.
 *
 * The compiler's internal calling convention is SysV-flavoured and uses the
 * register vocabulary from `encode.js` (source 0..15). Firmware entry points
 * use the Microsoft x64 ABI (RCX/RDX/R8/R9 + 32-byte shadow space), so every
 * call emitted here:
 *
 *   - aligns RSP to 16 and reserves shadow space,
 *   - keeps persistent state in stack locals rather than caller-saved
 *     registers (the firmware is free to clobber all of them),
 *   - calls the function pointer loaded from the EFI system table.
 *
 * Labels emitted: `__uefi_write`, `__uefi_alloc`, `__uefi_free`, `__exit`.
 * `__exit` replaces the Linux `exit(2)` implementation when the target is a
 * PE/UEFI image; it calls `BootServices->Exit(ImageHandle, status, 0, NULL)`.
 */

import {
  COND, addImm, addReg, andReg, callReg, cmpImm, cmpReg, ldr, ldrb, ldr32,
  ldpPost, movReg, mul, orrReg, ret, shlImm, shrImm, str, strb, str32,
  stpPre, subImm, subReg,
} from './encode.js';

const SYSTEM_TABLE_CON_OUT = 64;
const SYSTEM_TABLE_BOOT_SERVICES = 96;
const CON_OUT_OUTPUT_STRING = 8;
const BS_ALLOCATE_POOL = 64;
const BS_FREE_POOL = 72;
const BS_EXIT = 216;
const BS_LOCATE_PROTOCOL = 320;
const EFI_LOADER_DATA = 2;

// EFI_SERIAL_IO_PROTOCOL: Revision, Reset, SetAttributes, SetControlBits,
// GetControlBits, Write, Read, Mode. Only Write and the interface pointer are
// used; the firmware owns the actual UART registers.
const SERIAL_IO_WRITE = 40;

// EFI_GRAPHICS_OUTPUT_PROTOCOL: Revision, QueryMode, SetMode, Blt, Mode.
// The mode structure carries the framebuffer base and the current info block.
const GOP_MODE = 24;
const GOP_MODE_INFO = 8;
const GOP_MODE_FB_BASE = 24;
const GOP_INFO_WIDTH = 4;
const GOP_INFO_HEIGHT = 8;
const GOP_INFO_FORMAT = 12;
const GOP_INFO_STRIDE = 32;

// The runtime state block shared by the UART and GOP helpers.
const ST_SERIAL = 0;
const ST_SERIAL_TRIED = 8;
const ST_GOP = 16;
const ST_GOP_TRIED = 24;
const ST_FB = 32;
const ST_WIDTH = 40;
const ST_HEIGHT = 48;
const ST_STRIDE = 56;
const ST_FORMAT = 64;

// EFI_SERIAL_IO_PROTOCOL_GUID and EFI_GRAPHICS_OUTPUT_PROTOCOL_GUID, stored as
// two little-endian 64-bit words so LocateProtocol can read them off the stack.
const SERIAL_GUID_LO = 0x11D2F1D4BB25CF6Fn;
const SERIAL_GUID_HI = 0xFDC13F2790000C9An;
const GOP_GUID_LO = 0x4A3823DC9042A9DEn;
const GOP_GUID_HI = 0x6A5180D0DE7AFB96n;

/** Load BootServices->method into source register `reg`. */
function loadBootService(a, systemTableAddr, offset, reg) {
  a.addr(reg, systemTableAddr);
  a.emit(ldr(reg, reg, 0));
  a.emit(ldr(reg, reg, SYSTEM_TABLE_BOOT_SERVICES));
  a.emit(ldr(reg, reg, offset));
}

/**
 * Emit the UEFI UART, framebuffer, allocator and exit primitives.
 *
 * @param {import('./encode.js').Asm} a
 * @param {{
 *   systemTableAddr: number,  // data address holding EFI_SYSTEM_TABLE*
 *   imageHandleAddr: number,  // data address holding EFI_HANDLE
 *   stateAddr?: number,       // data address of the 128-byte host state block
 * }} cfg
 */
export function emitUefiRuntime(a, cfg) {
  const { systemTableAddr, imageHandleAddr, stateAddr } = cfg;
  if (stateAddr !== undefined) {
    emitUart(a, cfg);
    emitGop(a, cfg);
  }

  // ---- __uefi_write(x4 = buffer, x2 = length) ----------------------------
  // Convert UTF-8/ASCII bytes to UTF-16LE in a 512-byte stack buffer and call
  // ConOut->OutputString. Chunking keeps the stack frame fixed.
  a.label('__uefi_write');
  a.emit(stpPre(29, 30, 31, -16));   // push rbp; mov rbp, rsp
  a.movImm(6, -16);
  a.emit(andReg(31, 31, 6));         // align rsp down to 16
  a.emit(subImm(31, 31, 576));       // 512 buffer + shadow + locals
  a.emit(str(4, 29, -8));            // [rbp-8] = source bytes
  a.emit(str(2, 29, -16));           // [rbp-16] = remaining
  a.label('__uw_loop');
  a.emit(ldr(10, 29, -16));
  a.emit(cmpImm(10, 0));
  a.bcond(COND.EQ, '__uw_done');
  a.movImm(6, 256);
  a.emit(cmpReg(10, 6));
  a.bcond(COND.LE, '__uw_chunk');
  a.emit(movReg(10, 6));
  a.label('__uw_chunk');
  a.emit(ldr(6, 29, -8));            // r8 = source
  a.emit(addImm(7, 31, 32));         // r9 = UTF-16 buffer (above shadow)
  a.emit(movReg(9, 10));             // r11 = count
  a.label('__uw_conv');
  a.cbz(9, '__uw_conv_done');
  a.emit(ldrb(0, 6, 0));
  a.emit(strb(0, 7, 0));
  a.emit(strb(31, 7, 1));            // high byte = 0
  a.emit(addImm(6, 6, 1));
  a.emit(addImm(7, 7, 2));
  a.emit(subImm(9, 9, 1));
  a.b('__uw_conv');
  a.label('__uw_conv_done');
  a.emit(strb(31, 7, 0));            // CHAR16 NUL
  a.emit(strb(31, 7, 1));
  a.emit(str(6, 29, -8));            // advance source
  a.emit(ldr(0, 29, -16));
  a.emit(subReg(0, 0, 10));          // remaining -= count
  a.emit(str(0, 29, -16));
  a.addr(0, systemTableAddr);
  a.emit(ldr(0, 0, 0));              // rax = SystemTable
  a.emit(ldr(1, 0, SYSTEM_TABLE_CON_OUT));   // rcx = ConOut
  a.emit(ldr(6, 1, CON_OUT_OUTPUT_STRING));  // r8 = OutputString
  a.emit(addImm(2, 31, 32));         // rdx = buffer
  a.emit(callReg(6));                // Microsoft x64 call
  a.b('__uw_loop');
  a.label('__uw_done');
  a.emit(addImm(31, 29, 0));
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());

  // ---- __uefi_alloc(x0 = bytes) -> x0 = zeroed pointer or 0 --------------
  a.label('__uefi_alloc');
  a.emit(stpPre(29, 30, 31, -16));
  a.movImm(6, -16);
  a.emit(andReg(31, 31, 6));
  a.emit(subImm(31, 31, 96));
  a.emit(str(0, 29, -8));            // size
  a.addr(0, systemTableAddr);
  a.emit(ldr(0, 0, 0));
  a.emit(ldr(0, 0, SYSTEM_TABLE_BOOT_SERVICES));
  a.emit(ldr(7, 0, BS_ALLOCATE_POOL));       // r9 = AllocatePool
  a.movImm(1, EFI_LOADER_DATA);      // rcx = PoolType
  a.emit(ldr(2, 29, -8));            // rdx = Size
  a.emit(addImm(6, 29, -24));        // r8 = &Buffer
  a.emit(callReg(7));
  a.emit(cmpImm(0, 0));
  a.bcond(COND.NE, '__ua_fail');
  a.emit(ldr(0, 29, -24));           // rax = Buffer
  a.emit(str(0, 29, -32));
  a.movImm(1, 0);
  a.emit(ldr(2, 29, -8));
  a.bl('__memset');                  // zero the pool block
  a.emit(ldr(0, 29, -32));
  a.b('__ua_done');
  a.label('__ua_fail');
  a.movImm(0, 0);
  a.label('__ua_done');
  a.emit(addImm(31, 29, 0));
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());

  // ---- __uefi_free(x0 = pool block) -------------------------------------
  a.label('__uefi_free');
  a.emit(stpPre(29, 30, 31, -16));
  a.movImm(6, -16);
  a.emit(andReg(31, 31, 6));
  a.emit(subImm(31, 31, 64));
  a.emit(str(0, 29, -8));
  a.addr(0, systemTableAddr);
  a.emit(ldr(0, 0, 0));
  a.emit(ldr(0, 0, SYSTEM_TABLE_BOOT_SERVICES));
  a.emit(ldr(7, 0, BS_FREE_POOL));   // r9 = FreePool
  a.emit(ldr(1, 29, -8));            // rcx = Buffer
  a.emit(callReg(7));
  a.emit(addImm(31, 29, 0));
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());

  // ---- __exit(x0 = status) ----------------------------------------------
  a.label('__exit');
  a.emit(stpPre(29, 30, 31, -16));
  a.movImm(6, -16);
  a.emit(andReg(31, 31, 6));
  a.emit(subImm(31, 31, 64));
  a.emit(str(0, 29, -8));
  a.addr(1, imageHandleAddr);
  a.emit(ldr(1, 1, 0));              // rcx = ImageHandle
  a.emit(ldr(2, 29, -8));            // rdx = ExitStatus
  a.movImm(6, 0);                    // r8 = ExitDataSize
  a.movImm(7, 0);                    // r9 = ExitData
  a.addr(10, systemTableAddr);
  a.emit(ldr(10, 10, 0));
  a.emit(ldr(10, 10, SYSTEM_TABLE_BOOT_SERVICES));
  a.emit(ldr(10, 10, BS_EXIT));
  a.emit(callReg(10));
  a.label('__uefi_exit_hang');
  a.b('__uefi_exit_hang');
}

/**
 * `__uart_write(x4 = bytes, x2 = length)`.
 *
 * Boot Services LocateProtocol finds EFI_SERIAL_IO_PROTOCOL once and the
 * protocol's Write method receives raw bytes, so `console` is a real UART.
 * Firmware without a serial protocol falls back to ConOut, which keeps the
 * image usable on machines that only expose Simple Text Output.
 */
function emitUart(a, cfg) {
  const { systemTableAddr, stateAddr } = cfg;

  a.label('__uart_write');
  a.emit(stpPre(29, 30, 31, -16));
  a.movImm(6, -16);
  a.emit(andReg(31, 31, 6));
  a.emit(subImm(31, 31, 128));
  a.emit(str(4, 29, -8));            // [rbp-8] = buffer
  a.emit(str(2, 29, -16));           // [rbp-16] = remaining

  // Locate the serial protocol once; the tried flag prevents repeated calls on
  // firmware that does not provide one.
  a.addr(0, stateAddr);
  a.emit(ldr(1, 0, ST_SERIAL));
  a.cbnz(1, '__uart_loop');
  a.emit(ldr(1, 0, ST_SERIAL_TRIED));
  a.cbnz(1, '__uart_fallback');
  a.movImm(1, 1);
  a.emit(str(1, 0, ST_SERIAL_TRIED));

  a.movImm(6, SERIAL_GUID_LO);
  a.emit(str(6, 31, 32));
  a.movImm(6, SERIAL_GUID_HI);
  a.emit(str(6, 31, 40));
  a.emit(addImm(1, 31, 32));         // rcx = &GUID
  a.movImm(2, 0);                    // rdx = Registration = NULL
  a.emit(addImm(6, 31, 48));         // r8 = &Interface
  loadBootService(a, systemTableAddr, BS_LOCATE_PROTOCOL, 7);
  a.emit(callReg(7));
  a.emit(cmpImm(0, 0));
  a.bcond(COND.NE, '__uart_fallback');
  a.addr(0, stateAddr);
  a.emit(ldr(1, 31, 48));
  a.emit(str(1, 0, ST_SERIAL));

  a.label('__uart_loop');
  a.addr(0, stateAddr);
  a.emit(ldr(1, 0, ST_SERIAL));      // rcx = interface
  a.emit(ldr(2, 29, -16));           // remaining
  a.cbz(2, '__uart_done');
  a.emit(str(2, 31, 56));            // BufferSize = remaining
  a.emit(addImm(2, 31, 56));         // rdx = &BufferSize
  a.emit(ldr(6, 29, -8));            // r8 = buffer
  a.emit(ldr(7, 1, SERIAL_IO_WRITE));
  a.emit(callReg(7));
  a.emit(ldr(2, 31, 56));            // count written
  a.cbz(2, '__uart_done');
  a.emit(ldr(3, 29, -8));
  a.emit(addReg(3, 3, 2));
  a.emit(str(3, 29, -8));            // buffer += count
  a.emit(ldr(3, 29, -16));
  a.emit(subReg(3, 3, 2));
  a.emit(str(3, 29, -16));           // remaining -= count
  a.b('__uart_loop');

  a.label('__uart_fallback');
  a.emit(ldr(4, 29, -8));
  a.emit(ldr(2, 29, -16));
  a.bl('__uefi_write');

  a.label('__uart_done');
  a.emit(addImm(31, 29, 0));
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());
}

/**
 * GOP-backed `window` helpers. State lives in the shared block: interface,
 * framebuffer base, width, height, stride and pixel format. LocateProtocol is
 * called once, so per-pixel drawing does not re-enter the firmware.
 */
function emitGop(a, cfg) {
  const { systemTableAddr, stateAddr } = cfg;

  // ---- internal __gop_init() --------------------------------------------
  a.label('__gop_init');
  a.emit(stpPre(29, 30, 31, -16));
  a.movImm(6, -16);
  a.emit(andReg(31, 31, 6));
  a.emit(subImm(31, 31, 128));
  a.addr(0, stateAddr);
  a.emit(ldr(1, 0, ST_GOP_TRIED));
  a.cbnz(1, '__gi_done');
  a.movImm(1, 1);
  a.emit(str(1, 0, ST_GOP_TRIED));

  a.movImm(6, GOP_GUID_LO);
  a.emit(str(6, 31, 32));
  a.movImm(6, GOP_GUID_HI);
  a.emit(str(6, 31, 40));
  a.emit(addImm(1, 31, 32));
  a.movImm(2, 0);
  a.emit(addImm(6, 31, 48));
  loadBootService(a, systemTableAddr, BS_LOCATE_PROTOCOL, 7);
  a.emit(callReg(7));
  a.emit(cmpImm(0, 0));
  a.bcond(COND.NE, '__gi_done');

  a.addr(0, stateAddr);
  a.emit(ldr(1, 31, 48));            // GOP interface
  a.emit(str(1, 0, ST_GOP));
  a.emit(ldr(2, 1, GOP_MODE));       // Mode
  a.emit(ldr(3, 2, GOP_MODE_FB_BASE));
  a.emit(str(3, 0, ST_FB));
  a.emit(ldr(3, 2, GOP_MODE_INFO));  // Info
  a.emit(ldr32(4, 3, GOP_INFO_WIDTH));
  a.emit(str(4, 0, ST_WIDTH));
  a.emit(ldr32(4, 3, GOP_INFO_HEIGHT));
  a.emit(str(4, 0, ST_HEIGHT));
  a.emit(ldr32(4, 3, GOP_INFO_STRIDE));
  a.emit(str(4, 0, ST_STRIDE));
  a.emit(ldr32(4, 3, GOP_INFO_FORMAT));
  a.emit(str(4, 0, ST_FORMAT));

  a.label('__gi_done');
  a.emit(addImm(31, 29, 0));
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());

  // ---- width()/height() --------------------------------------------------
  for (const [label, off] of [
    ['__gop_width', ST_WIDTH], ['__gop_height', ST_HEIGHT],
  ]) {
    a.label(label);
    a.emit(stpPre(29, 30, 31, -16));
    a.movImm(6, -16);
    a.emit(andReg(31, 31, 6));
    a.emit(subImm(31, 31, 64));
    a.bl('__gop_init');
    a.addr(1, stateAddr);
    a.emit(ldr(0, 1, off));
    a.emit(addImm(31, 29, 0));
    a.emit(ldpPost(29, 30, 31, 16));
    a.emit(ret());
  }

  // ---- __gop_pixel(x0 = x, x1 = y, x2 = color) ---------------------------
  a.label('__gop_pixel');
  a.emit(stpPre(29, 30, 31, -16));
  a.movImm(6, -16);
  a.emit(andReg(31, 31, 6));
  a.emit(subImm(31, 31, 96));
  a.emit(str(0, 29, -8));
  a.emit(str(1, 29, -16));
  a.emit(str(2, 29, -24));
  a.bl('__gop_init');
  a.addr(0, stateAddr);
  a.emit(ldr(1, 0, ST_GOP));
  a.cbz(1, '__gp_done');
  a.emit(ldr(5, 29, -8));            // x
  a.emit(ldr(6, 29, -16));           // y
  a.emit(ldr(7, 29, -24));           // color
  a.emit(cmpImm(5, 0));
  a.bcond(COND.LT, '__gp_done');
  a.emit(cmpImm(6, 0));
  a.bcond(COND.LT, '__gp_done');
  a.emit(ldr(2, 0, ST_WIDTH));
  a.emit(cmpReg(5, 2));
  a.bcond(COND.GE, '__gp_done');
  a.emit(ldr(2, 0, ST_HEIGHT));
  a.emit(cmpReg(6, 2));
  a.bcond(COND.GE, '__gp_done');

  a.emit(ldr(2, 0, ST_STRIDE));
  a.emit(mul(6, 6, 2));              // y * stride
  a.emit(addReg(6, 6, 5));           // + x
  a.emit(shlImm(6, 2));               // * 4 bytes/pixel
  a.emit(ldr(2, 0, ST_FB));
  a.emit(addReg(6, 2, 6));           // framebuffer address

  emitColor(a, 'gp', '__gp_store');
  a.label('__gp_store');
  a.emit(str32(7, 6, 0));

  a.label('__gp_done');
  a.emit(addImm(31, 29, 0));
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());

  // ---- __gop_fill_rect(x0..x4 = x,y,w,h,color) ---------------------------
  a.label('__gop_fill_rect');
  a.emit(stpPre(29, 30, 31, -16));
  a.movImm(6, -16);
  a.emit(andReg(31, 31, 6));
  a.emit(subImm(31, 31, 96));
  a.emit(str(0, 29, -8));
  a.emit(str(1, 29, -16));
  a.emit(str(2, 29, -24));
  a.emit(str(3, 29, -32));
  a.emit(str(4, 29, -40));
  a.bl('__gop_init');
  a.addr(0, stateAddr);
  a.emit(ldr(1, 0, ST_GOP));
  a.cbz(1, '__gfr_done');
  a.emit(ldr(5, 29, -8));            // x
  a.emit(ldr(6, 29, -16));           // y
  a.emit(ldr(7, 29, -24));           // w
  a.emit(ldr(8, 29, -32));           // h
  a.emit(cmpImm(5, 0));
  a.bcond(COND.LT, '__gfr_done');
  a.emit(cmpImm(6, 0));
  a.bcond(COND.LT, '__gfr_done');
  a.emit(cmpImm(7, 0));
  a.bcond(COND.LE, '__gfr_done');
  a.emit(cmpImm(8, 0));
  a.bcond(COND.LE, '__gfr_done');
  a.emit(ldr(2, 0, ST_WIDTH));
  a.emit(subReg(9, 2, 5));
  a.emit(cmpReg(7, 9));
  a.bcond(COND.LE, '__gfr_w_ok');
  a.emit(movReg(7, 9));
  a.label('__gfr_w_ok');
  a.emit(ldr(2, 0, ST_HEIGHT));
  a.emit(subReg(9, 2, 6));
  a.emit(cmpReg(8, 9));
  a.bcond(COND.LE, '__gfr_h_ok');
  a.emit(movReg(8, 9));
  a.label('__gfr_h_ok');
  a.emit(cmpImm(7, 0));
  a.bcond(COND.LE, '__gfr_done');
  a.emit(cmpImm(8, 0));
  a.bcond(COND.LE, '__gfr_done');

  a.emit(ldr(2, 0, ST_FB));
  a.emit(ldr(3, 0, ST_STRIDE));
  a.emit(mul(9, 6, 3));              // y * stride
  a.emit(addReg(9, 9, 5));           // + x
  a.emit(shlImm(9, 2));
  a.emit(addReg(2, 2, 9));           // row start
  a.emit(shlImm(3, 2));              // row bytes
  a.emit(movReg(9, 3));              // row bytes survive emitColor
  // Keep the clamped width in source 10 across emitColor (clobbers 3/4/5/7)
  // and the per-row column counter in source 6 (clobbered by the loop).
  a.emit(movReg(10, 7));             // width
  a.emit(ldr(7, 29, -40));           // color
  emitColor(a, 'gfr', '__gfr_color_ok');
  a.label('__gfr_color_ok');
  a.emit(movReg(4, 7));              // native color for the store loop

  a.label('__gfr_row');
  a.cbz(8, '__gfr_done');
  a.emit(movReg(5, 2));              // ptr
  a.emit(movReg(6, 10));             // columns left = width
  a.label('__gfr_col');
  a.cbz(6, '__gfr_next');
  a.emit(str32(4, 5, 0));
  a.emit(addImm(5, 5, 4));
  a.emit(subImm(6, 6, 1));
  a.b('__gfr_col');
  a.label('__gfr_next');
  a.emit(addReg(2, 2, 9));
  a.emit(subImm(8, 8, 1));
  a.b('__gfr_row');

  a.label('__gfr_done');
  a.emit(addImm(31, 29, 0));
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());

  // ---- __gop_clear(x0 = color) -------------------------------------------
  a.label('__gop_clear');
  a.emit(stpPre(29, 30, 31, -16));
  a.movImm(6, -16);
  a.emit(andReg(31, 31, 6));
  a.emit(subImm(31, 31, 64));
  a.emit(str(0, 31, 32));
  a.bl('__gop_init');
  // Keep the state pointer in a scratch register: x1 is the y argument for
  // __gop_fill_rect and must not double as the block base after being zeroed.
  a.addr(5, stateAddr);
  a.emit(ldr(0, 5, ST_GOP));
  a.cbz(0, '__gc_done');
  a.movImm(0, 0);
  a.movImm(1, 0);
  a.emit(ldr(2, 5, ST_WIDTH));
  a.emit(ldr(3, 5, ST_HEIGHT));
  a.emit(ldr(4, 31, 32));
  a.bl('__gop_fill_rect');
  a.label('__gc_done');
  a.emit(addImm(31, 29, 0));
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());
}

/**
 * Convert a JS `0xRRGGBB` colour into the framebuffer's native 32-bit word.
 * GOP reports the channel order at runtime: RGB packs red in the low byte,
 * BGR packs blue there, and bit-mask modes receive the value verbatim.
 */
function emitColor(a, prefix, doneLabel) {
  a.emit(ldr(3, 0, ST_FORMAT));
  a.emit(cmpImm(3, 0));
  a.bcond(COND.NE, `__${prefix}_not_rgb`);
  // RGB: swap the red and blue bytes.
  a.movImm(4, 0xff);
  a.emit(andReg(4, 7, 4));
  a.emit(shlImm(4, 16));
  a.movImm(5, 0xff00);
  a.emit(andReg(5, 7, 5));
  a.emit(orrReg(4, 4, 5));
  a.emit(shrImm(7, 16));
  a.movImm(3, 0xff);
  a.emit(andReg(7, 7, 3));
  a.emit(orrReg(4, 4, 7));
  a.emit(movReg(7, 4));
  a.b(doneLabel);
  a.label(`__${prefix}_not_rgb`);
  a.emit(cmpImm(3, 1));
  a.bcond(COND.EQ, doneLabel);
  // Bit-mask mode: value is already in the caller's channel order.
}
