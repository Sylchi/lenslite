/**
 * UEFI Boot Services machine primitives for the AArch64 freestanding runtime.
 *
 * AArch64 firmware follows AAPCS64, the same convention the generated code
 * already uses, so no ABI shim is needed. The helpers still keep persistent
 * state in stack locals across firmware calls because x0-x18 are caller-saved.
 *
 * Labels emitted: `__uefi_write`, `__uefi_alloc`, `__uefi_free`, `__exit`.
 */

import {
  COND, addImm, addReg, andReg, b, bcond, bl, cbz, cbnz, cmpImm, cmpReg, ldr, ldrb,
  ldr32, ldpPost, lslImm, lsrImm, movReg, mul, orrReg, ret, stpPre, str, strb,
  str32, subImm, subReg,
} from './encode.js';

const SYSTEM_TABLE_CON_OUT = 64;
const SYSTEM_TABLE_BOOT_SERVICES = 96;
const CON_OUT_OUTPUT_STRING = 8;
const BS_ALLOCATE_POOL = 64;
const BS_FREE_POOL = 72;
const BS_EXIT = 216;
const BS_LOCATE_PROTOCOL = 320;
const EFI_LOADER_DATA = 2;

const SERIAL_IO_WRITE = 40;

const GOP_MODE = 24;
const GOP_MODE_INFO = 8;
const GOP_MODE_FB_BASE = 24;
const GOP_INFO_WIDTH = 4;
const GOP_INFO_HEIGHT = 8;
const GOP_INFO_FORMAT = 12;
const GOP_INFO_STRIDE = 32;

const ST_SERIAL = 0;
const ST_SERIAL_TRIED = 8;
const ST_GOP = 16;
const ST_GOP_TRIED = 24;
const ST_FB = 32;
const ST_WIDTH = 40;
const ST_HEIGHT = 48;
const ST_STRIDE = 56;
const ST_FORMAT = 64;

const SERIAL_GUID_LO = 0x11D2F1D4BB25CF6Fn;
const SERIAL_GUID_HI = 0xFDC13F2790000C9An;
const GOP_GUID_LO = 0x4A3823DC9042A9DEn;
const GOP_GUID_HI = 0x6A5180D0DE7AFB96n;

/** BLR Xn */
function blr(reg) {
  return 0xd63f0000 | ((reg & 31) << 5);
}

/** Load BootServices->method into register `reg`. */
function loadBootService(a, systemTableAddr, offset, reg) {
  a.addr(reg, systemTableAddr);
  a.emit(ldr(reg, reg, 0));
  a.emit(ldr(reg, reg, SYSTEM_TABLE_BOOT_SERVICES));
  a.emit(ldr(reg, reg, offset));
}

/**
 * @param {import('./encode.js').Asm} a
 * @param {{systemTableAddr:number, imageHandleAddr:number,
 *   stateAddr?:number}} cfg
 */
export function emitUefiRuntime(a, cfg) {
  const { systemTableAddr, imageHandleAddr, stateAddr } = cfg;
  if (stateAddr !== undefined) {
    emitUart(a, cfg);
    emitGop(a, cfg);
  }

  // ---- __uefi_write(x1 = buffer, x2 = length) ---------------------------
  a.label('__uefi_write');
  a.emit(stpPre(29, 30, 31, -16));
  a.emit(addImm(29, 31, 0));
  a.emit(subImm(31, 31, 544));       // 512-byte UTF-16 buffer + locals
  a.emit(str(1, 31, 520));           // source bytes
  a.emit(str(2, 31, 528));           // remaining
  a.label('__uw_loop');
  a.emit(ldr(10, 31, 528));
  a.cbz(10, '__uw_done');
  a.movImm(11, 256);
  a.emit(cmpReg(10, 11));
  a.bcond(COND.LE, '__uw_chunk');
  a.emit(movReg(10, 11));
  a.label('__uw_chunk');
  a.emit(ldr(12, 31, 520));          // x12 = source cursor
  a.emit(addImm(13, 31, 0));         // x13 = buffer cursor
  a.emit(movReg(14, 10));            // x14 = count
  a.label('__uw_conv');
  a.cbz(14, '__uw_conv_done');
  a.emit(ldrb(15, 12, 0));
  a.emit(strb(15, 13, 0));
  a.emit(strb(31, 13, 1));           // high byte = 0 (WZR)
  a.emit(addImm(12, 12, 1));
  a.emit(addImm(13, 13, 2));
  a.emit(subImm(14, 14, 1));
  a.b('__uw_conv');
  a.label('__uw_conv_done');
  a.emit(strb(31, 13, 0));
  a.emit(strb(31, 13, 1));
  a.emit(str(12, 31, 520));
  a.emit(ldr(0, 31, 528));
  a.emit(subReg(0, 0, 10));
  a.emit(str(0, 31, 528));
  a.addr(9, systemTableAddr);
  a.emit(ldr(9, 9, 0));              // x9 = SystemTable
  a.emit(ldr(0, 9, SYSTEM_TABLE_CON_OUT));
  a.emit(ldr(9, 0, CON_OUT_OUTPUT_STRING));
  a.emit(addImm(1, 31, 0));          // x1 = buffer
  a.emit(blr(9));
  a.b('__uw_loop');
  a.label('__uw_done');
  a.emit(addImm(31, 29, 0));
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());

  // ---- __uefi_alloc(x0 = bytes) -> x0 = zeroed pointer or 0 -------------
  a.label('__uefi_alloc');
  a.emit(stpPre(29, 30, 31, -16));
  a.emit(addImm(29, 31, 0));
  a.emit(subImm(31, 31, 64));
  a.emit(str(0, 31, 0));             // size
  a.addr(9, systemTableAddr);
  a.emit(ldr(9, 9, 0));
  a.emit(ldr(9, 9, SYSTEM_TABLE_BOOT_SERVICES));
  a.emit(ldr(9, 9, BS_ALLOCATE_POOL));
  a.movImm(0, EFI_LOADER_DATA);
  a.emit(ldr(1, 31, 0));
  a.emit(addImm(2, 31, 8));          // &Buffer
  a.emit(blr(9));
  a.cbnz(0, '__ua_fail');
  a.emit(ldr(0, 31, 8));
  a.emit(str(0, 31, 16));
  a.movImm(1, 0);
  a.emit(ldr(2, 31, 0));
  a.bl('__memset');
  a.emit(ldr(0, 31, 16));
  a.b('__ua_done');
  a.label('__ua_fail');
  a.movImm(0, 0);
  a.label('__ua_done');
  a.emit(addImm(31, 29, 0));
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());

  // ---- __uefi_free(x0 = pool block) ------------------------------------
  a.label('__uefi_free');
  a.emit(stpPre(29, 30, 31, -16));
  a.emit(addImm(29, 31, 0));
  a.emit(subImm(31, 31, 32));
  a.emit(str(0, 31, 0));
  a.addr(9, systemTableAddr);
  a.emit(ldr(9, 9, 0));
  a.emit(ldr(9, 9, SYSTEM_TABLE_BOOT_SERVICES));
  a.emit(ldr(9, 9, BS_FREE_POOL));
  a.emit(ldr(0, 31, 0));
  a.emit(blr(9));
  a.emit(addImm(31, 29, 0));
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());

  // ---- __exit(x0 = status) ---------------------------------------------
  a.label('__exit');
  a.emit(stpPre(29, 30, 31, -16));
  a.emit(addImm(29, 31, 0));
  a.emit(subImm(31, 31, 32));
  a.emit(str(0, 31, 0));
  a.addr(9, systemTableAddr);
  a.emit(ldr(9, 9, 0));
  a.emit(ldr(9, 9, SYSTEM_TABLE_BOOT_SERVICES));
  a.emit(ldr(9, 9, BS_EXIT));
  a.addr(0, imageHandleAddr);
  a.emit(ldr(0, 0, 0));
  a.emit(ldr(1, 31, 0));
  a.movImm(2, 0);
  a.movImm(3, 0);
  a.emit(blr(9));
  a.label('__uefi_exit_hang');
  a.b('__uefi_exit_hang');
}

/** `__uart_write(x1 = bytes, x2 = length)` through EFI_SERIAL_IO_PROTOCOL. */
function emitUart(a, cfg) {
  const { systemTableAddr, stateAddr } = cfg;

  a.label('__uart_write');
  a.emit(stpPre(29, 30, 31, -16));
  a.emit(addImm(29, 31, 0));
  a.emit(subImm(31, 31, 160));
  a.emit(str(1, 31, 152));
  a.emit(str(2, 31, 144));

  a.addr(9, stateAddr);
  a.emit(ldr(10, 9, ST_SERIAL));
  a.cbnz(10, '__uart_loop');
  a.emit(ldr(10, 9, ST_SERIAL_TRIED));
  a.cbnz(10, '__uart_fallback');
  a.movImm(10, 1);
  a.emit(str(10, 9, ST_SERIAL_TRIED));

  a.movImm(9, SERIAL_GUID_LO);
  a.emit(str(9, 31, 32));
  a.movImm(9, SERIAL_GUID_HI);
  a.emit(str(9, 31, 40));
  a.emit(addImm(0, 31, 32));
  a.movImm(1, 0);
  a.emit(addImm(2, 31, 48));
  loadBootService(a, systemTableAddr, BS_LOCATE_PROTOCOL, 9);
  a.emit(blr(9));
  a.cbnz(0, '__uart_fallback');
  a.emit(ldr(9, 31, 48));
  a.addr(10, stateAddr);
  a.emit(str(9, 10, ST_SERIAL));

  a.label('__uart_loop');
  a.addr(9, stateAddr);
  a.emit(ldr(10, 9, ST_SERIAL));
  a.emit(ldr(11, 31, 144));
  a.cbz(11, '__uart_done');
  a.emit(str(11, 31, 56));
  a.emit(addImm(1, 31, 56));
  a.emit(ldr(2, 31, 152));
  a.emit(movReg(0, 10));
  a.emit(ldr(9, 10, SERIAL_IO_WRITE));
  a.emit(blr(9));
  a.emit(ldr(11, 31, 56));
  a.cbz(11, '__uart_done');
  a.emit(ldr(12, 31, 152));
  a.emit(addReg(12, 12, 11));
  a.emit(str(12, 31, 152));
  a.emit(ldr(13, 31, 144));
  a.emit(subReg(13, 13, 11));
  a.emit(str(13, 31, 144));
  a.b('__uart_loop');

  a.label('__uart_fallback');
  a.emit(ldr(1, 31, 152));
  a.emit(ldr(2, 31, 144));
  a.bl('__uefi_write');

  a.label('__uart_done');
  a.emit(addImm(31, 29, 0));
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());
}

/** GOP-backed `window` helpers (LocateProtocol once, then framebuffer writes). */
function emitGop(a, cfg) {
  const { systemTableAddr, stateAddr } = cfg;

  a.label('__gop_init');
  a.emit(stpPre(29, 30, 31, -16));
  a.emit(addImm(29, 31, 0));
  a.emit(subImm(31, 31, 160));
  a.addr(9, stateAddr);
  a.emit(ldr(10, 9, ST_GOP_TRIED));
  a.cbnz(10, '__gi_done');
  a.movImm(10, 1);
  a.emit(str(10, 9, ST_GOP_TRIED));

  a.movImm(9, GOP_GUID_LO);
  a.emit(str(9, 31, 32));
  a.movImm(9, GOP_GUID_HI);
  a.emit(str(9, 31, 40));
  a.emit(addImm(0, 31, 32));
  a.movImm(1, 0);
  a.emit(addImm(2, 31, 48));
  loadBootService(a, systemTableAddr, BS_LOCATE_PROTOCOL, 9);
  a.emit(blr(9));
  a.cbnz(0, '__gi_done');

  a.emit(ldr(9, 31, 48));
  a.addr(10, stateAddr);
  a.emit(str(9, 10, ST_GOP));
  a.emit(ldr(11, 9, GOP_MODE));
  a.emit(ldr(12, 11, GOP_MODE_FB_BASE));
  a.emit(str(12, 10, ST_FB));
  a.emit(ldr(12, 11, GOP_MODE_INFO));
  a.emit(ldr32(13, 12, GOP_INFO_WIDTH));
  a.emit(str(13, 10, ST_WIDTH));
  a.emit(ldr32(13, 12, GOP_INFO_HEIGHT));
  a.emit(str(13, 10, ST_HEIGHT));
  a.emit(ldr32(13, 12, GOP_INFO_STRIDE));
  a.emit(str(13, 10, ST_STRIDE));
  a.emit(ldr32(13, 12, GOP_INFO_FORMAT));
  a.emit(str(13, 10, ST_FORMAT));

  a.label('__gi_done');
  a.emit(addImm(31, 29, 0));
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());

  for (const [label, off] of [
    ['__gop_width', ST_WIDTH], ['__gop_height', ST_HEIGHT],
  ]) {
    a.label(label);
    a.emit(stpPre(29, 30, 31, -16));
    a.emit(addImm(29, 31, 0));
    a.emit(subImm(31, 31, 32));
    a.bl('__gop_init');
    a.addr(9, stateAddr);
    a.emit(ldr(0, 9, off));
    a.emit(addImm(31, 29, 0));
    a.emit(ldpPost(29, 30, 31, 16));
    a.emit(ret());
  }

  a.label('__gop_pixel');
  a.emit(stpPre(29, 30, 31, -16));
  a.emit(addImm(29, 31, 0));
  a.emit(subImm(31, 31, 96));
  a.emit(str(0, 31, 64));
  a.emit(str(1, 31, 72));
  a.emit(str(2, 31, 80));
  a.bl('__gop_init');
  a.addr(9, stateAddr);
  a.emit(ldr(10, 9, ST_GOP));
  a.cbz(10, '__gp_done');
  a.emit(ldr(0, 31, 64));
  a.emit(ldr(1, 31, 72));
  a.emit(ldr(2, 31, 80));
  a.emit(cmpImm(0, 0));
  a.bcond(COND.LT, '__gp_done');
  a.emit(cmpImm(1, 0));
  a.bcond(COND.LT, '__gp_done');
  a.emit(ldr(11, 9, ST_WIDTH));
  a.emit(cmpReg(0, 11));
  a.bcond(COND.CS, '__gp_done');
  a.emit(ldr(11, 9, ST_HEIGHT));
  a.emit(cmpReg(1, 11));
  a.bcond(COND.CS, '__gp_done');
  a.emit(ldr(11, 9, ST_STRIDE));
  a.emit(mul(12, 1, 11));
  a.emit(addReg(12, 12, 0));
  a.emit(lslImm(12, 12, 2));
  a.emit(ldr(11, 9, ST_FB));
  a.emit(addReg(12, 11, 12));
  emitColorA64(a, 2, '__gp_store', 'gp');
  a.label('__gp_store');
  a.emit(str32(2, 12, 0));
  a.label('__gp_done');
  a.emit(addImm(31, 29, 0));
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());

  a.label('__gop_fill_rect');
  a.emit(stpPre(29, 30, 31, -16));
  a.emit(addImm(29, 31, 0));
  a.emit(subImm(31, 31, 128));
  a.emit(str(0, 31, 64));
  a.emit(str(1, 31, 72));
  a.emit(str(2, 31, 80));
  a.emit(str(3, 31, 88));
  a.emit(str(4, 31, 96));
  a.bl('__gop_init');
  a.addr(9, stateAddr);
  a.emit(ldr(10, 9, ST_GOP));
  a.cbz(10, '__gfr_done');
  a.emit(ldr(0, 31, 64));
  a.emit(ldr(1, 31, 72));
  a.emit(ldr(2, 31, 80));
  a.emit(ldr(3, 31, 88));
  a.emit(ldr(4, 31, 96));
  a.emit(cmpImm(0, 0));
  a.bcond(COND.LT, '__gfr_done');
  a.emit(cmpImm(1, 0));
  a.bcond(COND.LT, '__gfr_done');
  a.emit(cmpImm(2, 0));
  a.bcond(COND.LE, '__gfr_done');
  a.emit(cmpImm(3, 0));
  a.bcond(COND.LE, '__gfr_done');
  a.emit(ldr(11, 9, ST_WIDTH));
  a.emit(subReg(12, 11, 0));
  a.emit(cmpReg(2, 12));
  a.bcond(COND.LS, '__gfr_w_ok');
  a.emit(movReg(2, 12));
  a.label('__gfr_w_ok');
  a.emit(ldr(11, 9, ST_HEIGHT));
  a.emit(subReg(12, 11, 1));
  a.emit(cmpReg(3, 12));
  a.bcond(COND.LS, '__gfr_h_ok');
  a.emit(movReg(3, 12));
  a.label('__gfr_h_ok');
  a.emit(cmpImm(2, 0));
  a.bcond(COND.LE, '__gfr_done');
  a.emit(cmpImm(3, 0));
  a.bcond(COND.LE, '__gfr_done');
  a.emit(str(2, 31, 80));
  a.emit(str(3, 31, 88));

  a.emit(ldr(11, 9, ST_FB));
  a.emit(ldr(12, 9, ST_STRIDE));
  a.emit(mul(13, 1, 12));
  a.emit(addReg(13, 13, 0));
  a.emit(lslImm(13, 13, 2));
  a.emit(addReg(11, 11, 13));
  a.emit(lslImm(12, 12, 2));
  a.emit(ldr(4, 31, 96));
  emitColorA64(a, 4, '__gfr_color_ok', 'gfr');
  a.label('__gfr_color_ok');
  a.emit(ldr(7, 31, 80));
  a.emit(ldr(8, 31, 88));

  a.label('__gfr_row');
  a.cbz(8, '__gfr_done');
  a.emit(movReg(6, 11));
  a.emit(movReg(5, 7));
  a.label('__gfr_col');
  a.cbz(5, '__gfr_next');
  a.emit(str32(4, 6, 0));
  a.emit(addImm(6, 6, 4));
  a.emit(subImm(5, 5, 1));
  a.b('__gfr_col');
  a.label('__gfr_next');
  a.emit(addReg(11, 11, 12));
  a.emit(subImm(8, 8, 1));
  a.b('__gfr_row');

  a.label('__gfr_done');
  a.emit(addImm(31, 29, 0));
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());

  a.label('__gop_clear');
  a.emit(stpPre(29, 30, 31, -16));
  a.emit(addImm(29, 31, 0));
  a.emit(subImm(31, 31, 64));
  a.emit(str(0, 31, 32));
  a.bl('__gop_init');
  a.addr(9, stateAddr);
  a.emit(ldr(10, 9, ST_GOP));
  a.cbz(10, '__gc_done');
  a.movImm(0, 0);
  a.movImm(1, 0);
  a.emit(ldr(2, 9, ST_WIDTH));
  a.emit(ldr(3, 9, ST_HEIGHT));
  a.emit(ldr(4, 31, 32));
  a.bl('__gop_fill_rect');
  a.label('__gc_done');
  a.emit(addImm(31, 29, 0));
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());
}

/** Convert 0xRRGGBB into the GOP's native pixel word (RGB/BGR/bit-mask). */
function emitColorA64(a, colorReg, doneLabel, tag) {
  a.emit(ldr(3, 9, ST_FORMAT));
  a.emit(cmpImm(3, 0));
  a.bcond(COND.NE, `__${tag}_not_rgb`);
  a.movImm(5, 0xff);
  a.emit(andReg(6, colorReg, 5));
  a.emit(lslImm(6, 6, 16));
  a.movImm(5, 0xff00);
  a.emit(andReg(7, colorReg, 5));
  a.emit(orrReg(6, 6, 7));
  a.emit(lsrImm(7, colorReg, 16));
  a.movImm(5, 0xff);
  a.emit(andReg(7, 7, 5));
  a.emit(orrReg(6, 6, 7));
  a.emit(movReg(colorReg, 6));
  a.b(doneLabel);
  a.label(`__${tag}_not_rgb`);
  a.emit(cmpImm(3, 1));
  a.bcond(COND.EQ, doneLabel);
}
