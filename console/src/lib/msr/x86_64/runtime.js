/**
 * Freestanding runtime for generated x86_64 Linux binaries.
 *
 * Raw Linux syscalls only (no libc): write is rax=1, mmap is rax=9, exit is
 * rax=60. The generated code uses the same register-numbered vocabulary as the
 * AArch64 backend; encode.js maps those numbers onto x86_64 registers.
 *
 * Runtime routines only touch caller-saved registers (rax, rcx, rdx, rbx, rsi,
 * rdi, r8-r11). r12-r15 are reserved for the code generator's long-lived
 * handler/exception state and for concat buffers held across calls.
 */

import {
  COND, addImm, addReg, andReg, cmpImm, cmpReg, fcvtzs, fmovFromGpr, fmul, ldr, ldrb, ldr32, movReg, neg,
  orrReg, ret, scvtf, str, strb, str32, strPre, stpPre, ldpPost, subImm, subReg, svc, udiv, mul, msub, br, stur,
  shlImm, shrImm,
} from './encode.js';
import { nativeAvx512, pack } from './encode.js';
import { emitUefiRuntime } from './uefi.js';
import { emitLibm } from './libm.js';
import { SCRIPT_SERVICE, scriptSyscall } from '../platform/script-abi.js';

/** Emit a Linux syscall with the number in rax (source register 0). */
function syscall(a, nr) {
  a.movImm(0, nr);
  a.emit(svc());
}

/**
 * Bytes of headroom requested with each arena growth. The frontier is
 * monotonic: there is no free, so the only state is `bump` and the only
 * operation is "advance it". Growing by a chunk amortises the syscall over
 * thousands of small allocations instead of one mmap per block.
 */
const ALLOC_GROW = 1 << 20;

/**
 * Emit the runtime into an Asm instance.
 *
 * When `zmmFlagAddr` is given, an `__rt_init` label probes the CPU for AVX-512
 * (CPUID leaf 7 + XGETBV) and stores 0/1 at that address; the memory routines
 * dispatch their wide paths on it at runtime, so the same binary stays correct
 * on machines without ZMM state enabled.
 *
 * @param {import('./encode.js').Asm} a
 * @param {number} [zmmFlagAddr] writable byte address for the feature flag
 * @param {number} [heapMetaAddr] data address of the {bump,end} arena pair
 * @param {number} [freeAddr] data address of the free-list bucket array
 * @param {{uefi?:boolean, uart?:boolean, systemTableAddr?:number,
 *   imageHandleAddr?:number, stateAddr?:number, documentAddr?:number,
 *   documentCap?:number}} [runtime] runtime surfaces. Under UEFI the console sink
 *   is the SerialIo UART (falling back to ConOut), `document` is an in-memory
 *   text buffer and `window` is backed by GOP.
 */
export function emitRuntime(a, zmmFlagAddr, heapMetaAddr, freeAddr, runtime = {}) {
  const uefi = !!runtime.uefi;
  /** Emit one low-level stdout write: x4 = buffer, x2 = length. */
  const writeBytes = () => {
    if (uefi) {
      a.bl(runtime.uart ? '__uart_write' : '__uefi_write');
    } else {
      a.movImm(5, 1);              // rdi = stdout
      syscall(a, 1);
    }
  };
  /**
   * Emit one runtime group as a droppable region. The code generator compacts
   * the block after the program is emitted, keeping only groups the program
   * (transitively) calls, so a pure-compute binary does not carry the
   * allocator, stdio, file and socket runtimes.
   * @param {string} name @param {() => void} emit
   */
  const group = (name, emit) => {
    a.beginRegion(name);
    emit();
    a.endRegion();
  };

  group('stdio', () => {
    emitPrintStr(a, writeBytes);
    emitPrintInt(a);
    emitPrintEmit(a, writeBytes);
    emitPrintChar(a, writeBytes);
    emitPrintBases(a, writeBytes);
  });
  group('strings', () => {
    emitStrcat(a);
    emitIntcat(a);
    emitStrcmp(a);
    emitStrlen(a);
    emitJsStrcmp(a);
    emitLibcStrings(a);
  });
  group('stdlib', () => {
    emitLibcStdlib(a, uefi);
    emitMalloc(a, heapMetaAddr, freeAddr, uefi);
    emitStralloc(a, heapMetaAddr);
    emitFree(a, freeAddr, uefi);
    emitSort(a);
  });
  group('libm', () => emitLibm(a));
  group('io', () => {
    if (uefi) emitIoStubs(a);
    else {
      emitFileIO(a);
      emitNet(a);
    }
  });
  if (!uefi) group('surface', () => emitSurfaceSyscalls(a));
  group('memory', () => emitMemory(a, uefi ? false : nativeAvx512(), zmmFlagAddr));
  if (zmmFlagAddr !== undefined) group('feature-probe', () => emitFeatureProbe(a, zmmFlagAddr));
  group('exceptions', () => emitExceptionRuntime(a));
  if (runtime.documentAddr !== undefined) {
    group('document', () => emitDocument(a, runtime.documentAddr, runtime.documentCap || 8192));
  }
  group('script-services', () => emitScriptServices(a));
  if (uefi) {
    group('uefi', () => emitUefiRuntime(a, runtime));
  } else {
    group('exit', () => emitExit(a));
  }
}

/**
 * Probe AVX-512 at runtime and store 1/0 into a scratch byte.
 *
 * CPUID leaf 7 (EBX) selects AVX512F (bit 16) and AVX512DQ (bit 17); XGETBV
 * then confirms the OS enabled the opmask/ZMM upper state, which the kernel
 * can disable per-CPU feature mask. Both checks must pass or the wide memory
 * paths stay off and the routines fall back to their REP / byte loop forms.
 * @param {import('./encode.js').Asm} a @param {number} flagAddr
 */
function emitFeatureProbe(a, flagAddr) {
  a.label('__rt_init');
  a.movImm(4, 0);                       // rsi = flag value = 0 (fallback)
  a.addr(5, flagAddr);                  // rdi = flag byte address
  a.movImm(0, 7);                       // eax = leaf 7
  a.movImm(1, 0);                       // ecx = subleaf 0
  a.emit(pack([0x0f, 0xa2]));           // CPUID
  a.movImm(2, 0x30000);                 // rdx = mask AVX512F|AVX512DQ
  a.emit(pack([0x48, 0x85, 0xd3]));     // test rbx, rdx
  a.bcond(COND.EQ, '__rt_probe_done');  // CPU reports no AVX-512F/DQ
  a.movImm(1, 0);                       // ecx = 0 for XGETBV
  a.emit(pack([0x0f, 0x01, 0xd0]));     // XGETBV -> rax = low bits of XCR0
  a.emit(pack([0x48, 0x81, 0xe0, 0xe0, 0x00, 0x00, 0x00])); // and rax, 0xE0
  a.emit(cmpImm(0, 0xe0));
  a.bcond(COND.NE, '__rt_probe_done');
  a.movImm(4, 1);                       // rsi = 1: ZMM state fully enabled
  a.label('__rt_probe_done');
  a.emit(strb(4, 5, 0));                // flag byte = value
  a.emit(ret());
}

function emitPrintStr(a, writeBytes) {
  // x0 = NUL-terminated string.
  a.label('__print_str');
  a.emit(strPre(0, 31, -16));    // [sp] = start
  a.emit(movReg(1, 0));          // rcx = cursor
  a.label('__ps_len');
  a.emit(ldrb(2, 1, 0));
  a.cbz(2, '__ps_write');
  a.emit(addImm(1, 1, 1));
  a.b('__ps_len');
  a.label('__ps_write');
  a.emit(ldr(4, 31, 0));         // rsi = start
  a.emit(subReg(1, 1, 4));       // rcx = len
  a.emit(movReg(2, 1));          // rdx = len
  a.movImm(5, 1);                // rdi = stdout (ignored by UEFI helper)
  writeBytes();
  a.emit(addImm(31, 31, 16));
  a.emit(ret());
}

function emitPrintInt(a) {
  // x0 = value, x1 = field width, x2 = pad character.
  a.label('__print_int');
  a.emit(movReg(12, 1));         // r12 = width
  a.emit(movReg(13, 2));         // r13 = pad char
  a.emit(movReg(1, 0));          // value in rcx
  a.movImm(3, 0);                // negative flag
  a.emit(cmpImm(1, 0));
  a.bcond(COND.GE, '__pi_conv');
  a.emit(neg(1, 1));
  a.movImm(3, 1);
  a.label('__pi_conv');
  a.emit(subImm(31, 31, 80));    // digit + padding scratch
  a.emit(addImm(4, 31, 80));     // rsi = one past buffer (end)
  a.emit(movReg(10, 4));         // r10 = write cursor
  a.movImm(7, 10);               // divisor
  a.label('__pi_loop');
  a.emit(udiv(9, 1, 7));         // q = v / 10
  a.emit(msub(1, 9, 7, 1));      // r = v - q*10
  a.emit(addImm(1, 1, 48));      // '0' + r
  a.emit(subImm(10, 10, 1));
  a.emit(strb(1, 10, 0));
  a.emit(movReg(1, 9));          // v = q
  a.cbnz(1, '__pi_loop');
  a.bl('__print_emit');
  a.emit(addImm(31, 31, 80));
  a.emit(ret());
}

/**
 * Shared tail for the integer printers: x4 = one past digits, x10 = first
 * digit, x12 = field width, x13 = pad char, x3 = sign flag. Prepends the sign
 * and any required padding, then writes the buffer.
 */
function emitPrintEmit(a, writeBytes) {
  a.label('__print_emit');
  a.emit(subReg(6, 4, 10));      // r6 = digit count
  a.emit(movReg(7, 6));
  a.cbz(3, '__pe_nosign');
  a.emit(addImm(7, 7, 1));       // total includes the sign
  a.label('__pe_nosign');
  a.emit(subReg(6, 12, 7));      // r6 = padding needed
  a.emit(cmpImm(6, 0));
  a.bcond(COND.LE, '__pe_pad_done');
  a.cbz(3, '__pe_padchars');
  a.emit(cmpImm(13, 48));        // zero padding?
  a.bcond(COND.NE, '__pe_sign_then_pad');
  // Zero padding with a sign: zeros first, then the '-' (leftmost).
  a.label('__pe_zeros');
  a.emit(subImm(10, 10, 1));
  a.emit(strb(13, 10, 0));
  a.emit(subImm(6, 6, 1));
  a.cbnz(6, '__pe_zeros');
  a.emit(subImm(10, 10, 1));
  a.movImm(1, 45);
  a.emit(strb(1, 10, 0));
  a.b('__pe_write');
  // Space padding with a sign: the '-' sits next to the digits.
  a.label('__pe_sign_then_pad');
  a.emit(subImm(10, 10, 1));
  a.movImm(1, 45);
  a.emit(strb(1, 10, 0));
  a.label('__pe_padchars');
  a.emit(subImm(10, 10, 1));
  a.emit(strb(13, 10, 0));
  a.emit(subImm(6, 6, 1));
  a.cbnz(6, '__pe_padchars');
  a.b('__pe_write');
  a.label('__pe_pad_done');
  a.cbz(3, '__pe_write');
  a.emit(subImm(10, 10, 1));
  a.movImm(1, 45);               // '-'
  a.emit(strb(1, 10, 0));
  a.label('__pe_write');
  a.emit(subReg(2, 4, 10));
  a.emit(movReg(4, 10));
  a.movImm(5, 1);                // stdout
  writeBytes();
  a.emit(ret());
}

function emitPrintChar(a, writeBytes) {
  // x0 = character code; write its low byte to stdout.
  a.label('__print_char');
  a.emit(subImm(31, 31, 16));
  a.emit(strb(0, 31, 0));
  a.emit(movReg(4, 31));          // rsi = &byte
  a.movImm(2, 1);                // rdx = 1
  a.movImm(5, 1);                // rdi = stdout
  writeBytes();
  a.emit(addImm(31, 31, 16));
  a.emit(ret());
}

function emitPrintBases(a, writeBytes) {
  // __print_uint(x0 = value, x1 = width, x2 = pad char): decimal digits.
  a.label('__print_uint');
  a.emit(movReg(12, 1));
  a.emit(movReg(13, 2));
  a.movImm(3, 0);                // no sign
  a.emit(subImm(31, 31, 80));
  a.emit(addImm(4, 31, 80));     // rsi = one past the buffer
  a.emit(movReg(10, 4));         // write cursor
  a.movImm(7, 10);
  a.label('__pu_loop');
  a.emit(udiv(9, 0, 7));
  a.emit(msub(1, 9, 7, 0));
  a.emit(addImm(1, 1, 48));
  a.emit(subImm(10, 10, 1));
  a.emit(strb(1, 10, 0));
  a.emit(movReg(0, 9));
  a.cbnz(0, '__pu_loop');
  a.bl('__print_emit');
  a.emit(addImm(31, 31, 80));
  a.emit(ret());

  // __print_hex / __print_HEX(x0 = value, x1 = width, x2 = pad char).
  a.label('__print_hex');
  a.emit(movReg(12, 1));
  a.emit(movReg(13, 2));
  a.movImm(3, 0);
  a.movImm(6, 0);                // lowercase flag
  a.b('__ph_start');
  a.label('__print_HEX');
  a.emit(movReg(12, 1));
  a.emit(movReg(13, 2));
  a.movImm(3, 0);
  a.movImm(6, 1);
  a.label('__ph_start');
  a.emit(subImm(31, 31, 80));
  a.emit(addImm(4, 31, 80));
  a.emit(movReg(10, 4));
  a.movImm(7, 16);
  a.label('__ph_loop');
  a.emit(udiv(9, 0, 7));
  a.emit(msub(1, 9, 7, 0));
  a.emit(cmpImm(1, 10));
  a.bcond(COND.LT, '__ph_digit');
  a.emit(cmpImm(6, 0));
  a.bcond(COND.EQ, '__ph_lower');
  a.emit(addImm(1, 1, 55));      // 'A' - 10
  a.b('__ph_store');
  a.label('__ph_lower');
  a.emit(addImm(1, 1, 87));      // 'a' - 10
  a.b('__ph_store');
  a.label('__ph_digit');
  a.emit(addImm(1, 1, 48));
  a.label('__ph_store');
  a.emit(subImm(10, 10, 1));
  a.emit(strb(1, 10, 0));
  a.emit(movReg(0, 9));
  a.cbnz(0, '__ph_loop');
  a.bl('__print_emit');
  a.emit(addImm(31, 31, 80));
  a.emit(ret());

  // __print_oct(x0 = value, x1 = width, x2 = pad char): base-8 digits.
  a.label('__print_oct');
  a.emit(movReg(12, 1));
  a.emit(movReg(13, 2));
  a.movImm(3, 0);
  a.emit(subImm(31, 31, 80));
  a.emit(addImm(4, 31, 80));
  a.emit(movReg(10, 4));
  a.movImm(7, 8);
  a.label('__po_loop');
  a.emit(udiv(9, 0, 7));
  a.emit(msub(1, 9, 7, 0));
  a.emit(addImm(1, 1, 48));
  a.emit(subImm(10, 10, 1));
  a.emit(strb(1, 10, 0));
  a.emit(movReg(0, 9));
  a.cbnz(0, '__po_loop');
  a.bl('__print_emit');
  a.emit(addImm(31, 31, 80));
  a.emit(ret());

  // __print_ptr(x0 = address): "0x" followed by hex digits.
  a.label('__print_ptr');
  a.emit(movReg(11, 0));         // r12 survives the write syscall
  a.emit(subImm(31, 31, 16));
  a.movImm(1, 48);               // '0'
  a.emit(strb(1, 31, 0));
  a.movImm(1, 120);              // 'x'
  a.emit(strb(1, 31, 1));
  a.emit(movReg(4, 31));
  a.movImm(2, 2);
  a.movImm(5, 1);
  writeBytes();
  a.emit(movReg(0, 11));
  a.emit(addImm(31, 31, 16));
  a.movImm(1, 0);                // no field width
  a.movImm(2, 48);
  a.b('__print_hex');

  // __print_float(x0 = double bits, x1 = fractional digits): fixed notation.
  a.label('__print_float');
  a.emit(subImm(31, 31, 80));
  a.emit(addImm(4, 31, 80));     // rsi = one past the buffer
  a.emit(movReg(10, 4));         // write cursor
  a.emit(fmovFromGpr(0, 0));     // xmm0 = value
  a.movImm(2, 1);                // pow10 = 10^precision
  a.emit(movReg(11, 1));
  a.label('__pf_pow');
  a.cbz(11, '__pf_scaled');
  a.movImm(3, 10);
  a.emit(mul(2, 2, 3));
  a.emit(subImm(11, 11, 1));
  a.b('__pf_pow');
  a.label('__pf_scaled');
  a.emit(scvtf(1, 2));           // xmm1 = (double)pow10
  a.emit(fmul(0, 0, 1));         // value *= pow10
  a.emit(fcvtzs(0, 0));          // scaled integer (truncated)
  a.movImm(3, 0);                // negative flag
  a.emit(cmpImm(0, 0));
  a.bcond(COND.GE, '__pf_abs');
  a.emit(neg(0, 0));
  a.movImm(3, 1);
  a.label('__pf_abs');
  a.emit(movReg(11, 1));         // fractional digit count
  a.movImm(7, 10);
  a.cbz(11, '__pf_int');
  a.label('__pf_frac');
  a.emit(udiv(9, 0, 7));
  a.emit(msub(1, 9, 7, 0));
  a.emit(addImm(1, 1, 48));
  a.emit(subImm(10, 10, 1));
  a.emit(strb(1, 10, 0));
  a.emit(movReg(0, 9));
  a.emit(subImm(11, 11, 1));
  a.cbnz(11, '__pf_frac');
  a.movImm(1, 46);               // '.'
  a.emit(subImm(10, 10, 1));
  a.emit(strb(1, 10, 0));
  a.label('__pf_int');
  a.movImm(7, 10);
  a.label('__pf_iloop');
  a.emit(udiv(9, 0, 7));
  a.emit(msub(1, 9, 7, 0));
  a.emit(addImm(1, 1, 48));
  a.emit(subImm(10, 10, 1));
  a.emit(strb(1, 10, 0));
  a.emit(movReg(0, 9));
  a.cbnz(0, '__pf_iloop');
  a.cbz(3, '__pf_write');
  a.movImm(1, 45);               // '-'
  a.emit(subImm(10, 10, 1));
  a.emit(strb(1, 10, 0));
  a.label('__pf_write');
  a.emit(subReg(2, 4, 10));
  a.emit(movReg(4, 10));
  a.movImm(5, 1);
  writeBytes();
  a.emit(addImm(31, 31, 80));
  a.emit(ret());
}

/**
 * Thin wrappers for the owned script realm. The WebIDL binding calls one of
 * these symbols; the syscall carries the operation id and the emulator hands
 * the string argument to the capability that installed the service.
 */
function emitScriptServices(a) {
  const wrap = (label, service) => {
    a.label(label);
    a.emit(movReg(5, 0));          // rdi = first WebIDL argument (x0)
    syscall(a, scriptSyscall(service));
    a.emit(ret());
  };
  wrap('__script_document_write', SCRIPT_SERVICE.DOCUMENT_WRITE);
  wrap('__script_document_writeln', SCRIPT_SERVICE.DOCUMENT_WRITELN);
  wrap('__script_window_open', SCRIPT_SERVICE.WINDOW_OPEN);
}

/**
 * `document` is a plain in-memory text buffer. Its first word is the current
 * byte length and the bytes themselves start eight bytes later, so the JS
 * front end can treat it as a value (a `char*` for `textContent`) without any
 * firmware or framebuffer involvement.
 *
 * Helpers take arg0 in source register 0 and only touch caller-saved registers
 * unless they call another runtime routine.
 */
function emitDocument(a, docAddr, cap) {
  // __doc_clear()
  a.label('__doc_clear');
  a.addr(1, docAddr);
  a.movImm(2, 0);
  a.emit(str(2, 1, 0));
  a.emit(strb(31, 1, 8));
  a.emit(ret());

  // __doc_text() -> char*
  a.label('__doc_text');
  a.addr(0, docAddr + 8);
  a.emit(ret());

  // __doc_write(x0 = char*) and __doc_append(x0 = char*): append until NUL.
  a.label('__doc_write');
  a.label('__doc_append');
  a.addr(1, docAddr);
  a.emit(ldr(2, 1, 0));           // rdx = current length
  a.emit(addImm(3, 1, 8));        // rbx = data base
  a.emit(addReg(3, 3, 2));        // rbx = data base + length
  a.movImm(6, Math.max(0, cap - 9));
  a.label('__doc_append_loop');
  a.emit(ldrb(4, 0, 0));          // rsi = *src
  a.cbz(4, '__doc_append_done');
  a.emit(cmpReg(2, 6));
  a.bcond(COND.GE, '__doc_append_done');
  a.emit(strb(4, 3, 0));
  a.emit(addImm(0, 0, 1));
  a.emit(addImm(3, 3, 1));
  a.emit(addImm(2, 2, 1));
  a.b('__doc_append_loop');
  a.label('__doc_append_done');
  a.emit(strb(31, 3, 0));         // NUL terminator
  a.addr(1, docAddr);
  a.emit(str(2, 1, 0));
  a.emit(ret());

  // __doc_writeln(x0 = char*)
  a.label('__doc_writeln');
  a.emit(stpPre(29, 30, 31, -16));
  a.movImm(6, -16);
  a.emit(andReg(31, 31, 6));
  a.emit(subImm(31, 31, 64));
  a.bl('__doc_append');
  a.addr(1, docAddr);
  a.emit(ldr(2, 1, 0));
  a.emit(addImm(3, 1, 8));
  a.emit(addReg(3, 3, 2));
  a.movImm(4, 10);
  a.emit(strb(4, 3, 0));
  a.emit(addImm(2, 2, 1));
  a.emit(str(2, 1, 0));
  a.emit(strb(31, 3, 1));
  a.emit(addImm(31, 29, 0));
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());

  // __doc_set_text(x0 = char*)
  a.label('__doc_set_text');
  a.emit(stpPre(29, 30, 31, -16));
  a.movImm(6, -16);
  a.emit(andReg(31, 31, 6));
  a.emit(subImm(31, 31, 64));
  a.emit(str(0, 31, 32));
  a.bl('__doc_clear');
  a.emit(ldr(0, 31, 32));
  a.bl('__doc_append');
  a.emit(addImm(31, 29, 0));
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());
}

function emitStrcat(a) {
  // x0 = dst, x1 = src; returns pointer to the new NUL.
  a.label('__strcat');
  a.emit(movReg(2, 0));
  a.label('__sc_copy');
  a.emit(ldrb(3, 1, 0));
  a.cbz(3, '__sc_done');
  a.emit(strb(3, 2, 0));
  a.emit(addImm(1, 1, 1));
  a.emit(addImm(2, 2, 1));
  a.b('__sc_copy');
  a.label('__sc_done');
  a.emit(strb(31, 2, 0));        // zero register -> NUL
  a.emit(movReg(0, 2));
  a.emit(ret());
}

function emitIntcat(a) {
  // x0 = dst, x1 = value; returns pointer to the new NUL.
  a.label('__intcat');
  a.emit(movReg(5, 0));          // rdi = dst cursor (survives div)
  a.movImm(3, 0);                // negative flag
  a.emit(cmpImm(1, 0));
  a.bcond(COND.GE, '__ic_conv');
  a.emit(neg(1, 1));
  a.movImm(3, 1);
  a.label('__ic_conv');
  a.emit(subImm(31, 31, 32));
  a.emit(addImm(4, 31, 31));     // rsi = end (last byte reserved for NUL)
  a.emit(movReg(10, 4));         // r10 = cursor
  a.movImm(7, 10);
  a.label('__ic_loop');
  a.emit(udiv(9, 1, 7));
  a.emit(msub(1, 9, 7, 1));
  a.emit(addImm(1, 1, 48));
  a.emit(subImm(10, 10, 1));
  a.emit(strb(1, 10, 0));
  a.emit(movReg(1, 9));
  a.cbnz(1, '__ic_loop');
  a.cbz(3, '__ic_copy');
  a.emit(subImm(10, 10, 1));
  a.movImm(1, 45);
  a.emit(strb(1, 10, 0));
  a.label('__ic_copy');
  a.emit(strb(31, 4, 0));        // NUL just past the highest digit
  a.emit(ldrb(1, 10, 0));
  a.cbz(1, '__ic_done');
  a.emit(strb(1, 5, 0));
  a.emit(addImm(10, 10, 1));
  a.emit(addImm(5, 5, 1));
  a.b('__ic_copy');
  a.label('__ic_done');
  a.emit(strb(31, 5, 0));
  a.emit(movReg(0, 5));
  a.emit(addImm(31, 31, 32));
  a.emit(ret());
}

function emitStrcmp(a) {
  // x0 = a, x1 = b; returns 0 when equal, nonzero otherwise.
  a.label('__strcmp');
  a.label('__st_loop');
  a.emit(ldrb(2, 0, 0));
  a.emit(ldrb(3, 1, 0));
  a.emit(cmpReg(2, 3));
  a.bcond(COND.NE, '__st_diff');
  a.cbz(2, '__st_eq');
  a.emit(addImm(0, 0, 1));
  a.emit(addImm(1, 1, 1));
  a.b('__st_loop');
  a.label('__st_eq');
  a.movImm(0, 0);
  a.emit(ret());
  a.label('__st_diff');
  a.emit(subReg(0, 2, 3));       // return (int)a - (int)b
  a.emit(ret());
}

function emitStrlen(a) {
  // x0 = NUL-terminated string; returns its length.
  // Keep the start in rbx: the x86-64 encoder's two-operand SUB clobbers its
  // destination before reading the second source, so `subReg(0, 1, 0)` would
  // collapse to zero when start and cursor are both rax.
  a.label('__strlen');
  a.emit(movReg(3, 0));
  a.emit(movReg(1, 0));
  a.label('__sl_loop');
  a.emit(ldrb(2, 1, 0));
  a.cbz(2, '__sl_done');
  a.emit(addImm(1, 1, 1));
  a.b('__sl_loop');
  a.label('__sl_done');
  a.emit(subReg(0, 1, 3));
  a.emit(ret());
}

function emitJsStrcmp(a) {
  // __js_strcmp(data1, len1, data2, len2) -> negative / zero / positive.
  // The explicit lengths make the comparison independent of NUL bytes and
  // avoid re-deriving either length. x0=d1 x1=l1 x2=d2 x3=l2.
  a.label('__js_strcmp');
  a.emit(movReg(6, 0));            // r8 = d1 cursor
  a.emit(movReg(7, 2));            // r9 = d2 cursor
  a.emit(cmpReg(1, 3));
  a.bcond(COND.LT, '__jsc_min1');
  a.emit(movReg(4, 3));            // rsi = l2 (shorter or equal)
  a.b('__jsc_loop');
  a.label('__jsc_min1');
  a.emit(movReg(4, 1));            // rsi = l1
  a.label('__jsc_loop');
  a.emit(cmpImm(4, 0));
  a.bcond(COND.EQ, '__jsc_len');
  a.emit(ldrb(9, 6, 0));
  a.emit(ldrb(10, 7, 0));
  a.emit(cmpReg(9, 10));
  a.bcond(COND.NE, '__jsc_diff');
  a.emit(addImm(6, 6, 1));
  a.emit(addImm(7, 7, 1));
  a.emit(subImm(4, 4, 1));
  a.b('__jsc_loop');
  a.label('__jsc_diff');
  a.emit(subReg(0, 9, 10));
  a.emit(ret());
  a.label('__jsc_len');
  a.emit(cmpReg(1, 3));
  a.bcond(COND.EQ, '__jsc_eq');
  a.bcond(COND.LT, '__jsc_less');
  a.movImm(0, 1);
  a.emit(ret());
  a.label('__jsc_less');
  a.movImm(0, -1);
  a.emit(ret());
  a.label('__jsc_eq');
  a.movImm(0, 0);
  a.emit(ret());
}

function emitLibcStrings(a) {
  // __strcpy(dst, src) -> dst
  a.label('__strcpy');
  a.emit(movReg(2, 0));          // rdx = dst cursor
  a.label('__scpy_loop');
  a.emit(ldrb(3, 1, 0));
  a.emit(strb(3, 2, 0));
  a.cbz(3, '__scpy_done');
  a.emit(addImm(1, 1, 1));
  a.emit(addImm(2, 2, 1));
  a.b('__scpy_loop');
  a.label('__scpy_done');
  a.emit(ret());

  // __strncpy(dst, src, n) -> dst, zero-padding when src is shorter
  a.label('__strncpy');
  a.emit(movReg(3, 0));          // rbx = dst cursor
  a.emit(movReg(4, 1));          // rsi = src cursor
  a.emit(movReg(5, 2));          // rdi = remaining
  a.label('__sncpy_loop');
  a.emit(cmpImm(5, 0));
  a.bcond(COND.EQ, '__sncpy_done');
  a.emit(ldrb(6, 4, 0));
  a.emit(strb(6, 3, 0));
  a.emit(addImm(3, 3, 1));
  a.emit(addImm(4, 4, 1));
  a.emit(subImm(5, 5, 1));
  a.cbz(6, '__sncpy_pad');
  a.b('__sncpy_loop');
  a.label('__sncpy_pad');
  a.emit(cmpImm(5, 0));
  a.bcond(COND.EQ, '__sncpy_done');
  a.emit(strb(31, 3, 0));
  a.emit(addImm(3, 3, 1));
  a.emit(subImm(5, 5, 1));
  a.b('__sncpy_pad');
  a.label('__sncpy_done');
  a.emit(ret());

  // __strcat_c(dst, src) -> dst (C semantics: append at the end of dst,
  // unlike __strcat's cursor mode which writes at dst directly).
  a.label('__strcat_c');
  a.emit(movReg(2, 0));          // rdx = dst cursor
  a.label('__scatc_find');
  a.emit(ldrb(3, 2, 0));
  a.cbz(3, '__scatc_copy');
  a.emit(addImm(2, 2, 1));
  a.b('__scatc_find');
  a.label('__scatc_copy');
  a.emit(ldrb(3, 1, 0));
  a.emit(strb(3, 2, 0));
  a.cbz(3, '__scatc_done');
  a.emit(addImm(1, 1, 1));
  a.emit(addImm(2, 2, 1));
  a.b('__scatc_copy');
  a.label('__scatc_done');
  a.emit(ret());

  // __strncat(dst, src, n) -> dst
  a.label('__strncat');
  a.emit(movReg(3, 0));          // rbx = dst cursor
  a.label('__sncat_find');
  a.emit(ldrb(6, 3, 0));
  a.cbz(6, '__sncat_copy_start');
  a.emit(addImm(3, 3, 1));
  a.b('__sncat_find');
  a.label('__sncat_copy_start');
  a.emit(movReg(4, 1));          // rsi = src cursor
  a.emit(movReg(5, 2));          // rdi = remaining
  a.label('__sncat_loop');
  a.emit(cmpImm(5, 0));
  a.bcond(COND.EQ, '__sncat_done');
  a.emit(ldrb(6, 4, 0));
  a.cbz(6, '__sncat_done');
  a.emit(strb(6, 3, 0));
  a.emit(addImm(3, 3, 1));
  a.emit(addImm(4, 4, 1));
  a.emit(subImm(5, 5, 1));
  a.b('__sncat_loop');
  a.label('__sncat_done');
  a.emit(strb(31, 3, 0));
  a.emit(ret());

  // __strncmp(a, b, n) -> <0, 0, >0
  a.label('__strncmp');
  a.emit(movReg(3, 0));          // rbx = a cursor
  a.emit(movReg(4, 1));          // rsi = b cursor
  a.emit(movReg(5, 2));          // rdi = remaining
  a.label('__sncmp_loop');
  a.emit(cmpImm(5, 0));
  a.bcond(COND.EQ, '__sncmp_eq');
  a.emit(ldrb(6, 3, 0));
  a.emit(ldrb(7, 4, 0));
  a.emit(cmpReg(6, 7));
  a.bcond(COND.NE, '__sncmp_diff');
  a.cbz(6, '__sncmp_eq');
  a.emit(addImm(3, 3, 1));
  a.emit(addImm(4, 4, 1));
  a.emit(subImm(5, 5, 1));
  a.b('__sncmp_loop');
  a.label('__sncmp_eq');
  a.movImm(0, 0);
  a.emit(ret());
  a.label('__sncmp_diff');
  a.emit(subReg(0, 6, 7));
  a.emit(ret());

  // __strchr(s, c) -> pointer to first c, or NULL
  a.label('__strchr');
  a.label('__schr_loop');
  a.emit(ldrb(2, 0, 0));
  a.emit(cmpReg(2, 1));
  a.bcond(COND.EQ, '__schr_found');
  a.cbz(2, '__schr_none');
  a.emit(addImm(0, 0, 1));
  a.b('__schr_loop');
  a.label('__schr_none');
  a.movImm(0, 0);
  a.label('__schr_found');
  a.emit(ret());

  // __strrchr(s, c) -> pointer to last c, or NULL
  a.label('__strrchr');
  a.movImm(2, 0);                // rdx = last match
  a.label('__srrchr_loop');
  a.emit(ldrb(3, 0, 0));
  a.emit(cmpReg(3, 1));
  a.bcond(COND.NE, '__srrchr_next');
  a.emit(movReg(2, 0));
  a.label('__srrchr_next');
  a.cbz(3, '__srrchr_done');
  a.emit(addImm(0, 0, 1));
  a.b('__srrchr_loop');
  a.label('__srrchr_done');
  a.emit(movReg(0, 2));
  a.emit(ret());

  // __strstr(haystack, needle) -> first occurrence, or NULL
  a.label('__strstr');
  a.emit(movReg(3, 1));          // rbx = needle start
  a.emit(ldrb(7, 3, 0));
  a.cbz(7, '__sstr_empty');
  a.label('__sstr_outer');
  a.emit(ldrb(6, 0, 0));
  a.cbz(6, '__sstr_none');
  a.emit(movReg(4, 0));          // rsi = candidate
  a.emit(movReg(5, 3));          // rdi = needle cursor
  a.label('__sstr_inner');
  a.emit(ldrb(7, 5, 0));
  a.cbz(7, '__sstr_found');
  a.emit(ldrb(6, 4, 0));
  a.emit(cmpReg(6, 7));
  a.bcond(COND.NE, '__sstr_next');
  a.emit(addImm(4, 4, 1));
  a.emit(addImm(5, 5, 1));
  a.b('__sstr_inner');
  a.label('__sstr_next');
  a.emit(addImm(0, 0, 1));
  a.b('__sstr_outer');
  a.label('__sstr_found');
  a.emit(ret());                 // r0 already points at the match
  a.label('__sstr_empty');
  a.emit(ret());                 // empty needle matches at haystack
  a.label('__sstr_none');
  a.movImm(0, 0);
  a.emit(ret());

  // __strdup(s) -> newly allocated copy
  a.label('__strdup');
  a.emit(subImm(31, 31, 32));
  a.emit(str(0, 31, 0));
  a.bl('__strlen');
  a.emit(addImm(0, 0, 1));
  a.emit(str(0, 31, 8));
  a.bl('__malloc');
  a.emit(str(0, 31, 16));
  a.emit(ldr(1, 31, 0));
  a.emit(ldr(0, 31, 16));
  a.bl('__strcpy');
  a.emit(ldr(0, 31, 16));
  a.emit(addImm(31, 31, 32));
  a.emit(ret());

  // __memchr(s, c, n) -> pointer to first c in n bytes, or NULL
  a.label('__memchr');
  a.emit(movReg(3, 0));          // rbx = cursor
  a.emit(movReg(4, 2));          // rsi = remaining
  a.label('__mchr_loop');
  a.emit(cmpImm(4, 0));
  a.bcond(COND.EQ, '__mchr_none');
  a.emit(ldrb(5, 3, 0));
  a.emit(cmpReg(5, 1));
  a.bcond(COND.EQ, '__mchr_found');
  a.emit(addImm(3, 3, 1));
  a.emit(subImm(4, 4, 1));
  a.b('__mchr_loop');
  a.label('__mchr_found');
  a.emit(movReg(0, 3));
  a.emit(ret());
  a.label('__mchr_none');
  a.movImm(0, 0);
  a.emit(ret());
}

function emitLibcStdlib(a, uefi) {
  // __atoi(s) / __atol(s) / __strtol(s, endptr, base) -> int
  a.label('__atoi');
  a.label('__atol');
  a.movImm(2, 10);                // atoi/atol use base 10
  a.movImm(1, 0);                 // and no endptr
  a.b('__strtol');
  a.label('__strtol');
  a.movImm(5, 0);                 // accumulator
  a.movImm(6, 0);                 // negative flag
  a.label('__sl_skip');
  a.emit(ldrb(3, 0, 0));
  a.emit(cmpImm(3, 32));
  a.bcond(COND.GT, '__sl_sign');
  a.cbz(3, '__sl_finish');
  a.emit(addImm(0, 0, 1));
  a.b('__sl_skip');
  a.label('__sl_sign');
  a.emit(cmpImm(3, 45));          // '-'
  a.bcond(COND.NE, '__sl_plus');
  a.movImm(6, 1);
  a.emit(addImm(0, 0, 1));
  a.b('__sl_base');
  a.label('__sl_plus');
  a.emit(cmpImm(3, 43));          // '+'
  a.bcond(COND.NE, '__sl_base');
  a.emit(addImm(0, 0, 1));
  a.label('__sl_base');
  a.cbz(2, '__sl_auto');
  a.emit(cmpImm(2, 16));
  a.bcond(COND.NE, '__sl_digits');
  // Explicit base 16: skip an optional 0x / 0X prefix.
  a.emit(ldrb(3, 0, 0));
  a.emit(cmpImm(3, 48));          // '0'
  a.bcond(COND.NE, '__sl_digits');
  a.emit(ldrb(4, 0, 1));
  a.emit(cmpImm(4, 120));         // 'x'
  a.bcond(COND.EQ, '__sl_skip0x');
  a.emit(cmpImm(4, 88));          // 'X'
  a.bcond(COND.NE, '__sl_digits');
  a.label('__sl_skip0x');
  a.emit(addImm(0, 0, 2));
  a.b('__sl_digits');
  a.label('__sl_auto');
  // Base 0: 0x -> 16, leading 0 -> 8, otherwise 10.
  a.emit(ldrb(3, 0, 0));
  a.emit(cmpImm(3, 48));          // '0'
  a.bcond(COND.NE, '__sl_auto10');
  a.emit(ldrb(4, 0, 1));
  a.emit(cmpImm(4, 120));         // 'x'
  a.bcond(COND.EQ, '__sl_auto16');
  a.emit(cmpImm(4, 88));          // 'X'
  a.bcond(COND.EQ, '__sl_auto16');
  a.movImm(2, 8);
  a.b('__sl_digits');
  a.label('__sl_auto10');
  a.movImm(2, 10);
  a.b('__sl_digits');
  a.label('__sl_auto16');
  a.movImm(2, 16);
  a.emit(addImm(0, 0, 2));        // consume 0x
  a.label('__sl_digits');
  a.emit(ldrb(3, 0, 0));
  a.cbz(3, '__sl_finish');
  a.emit(cmpImm(3, 48));          // '0'
  a.bcond(COND.LT, '__sl_lower');
  a.emit(cmpImm(3, 57));          // '9'
  a.bcond(COND.GT, '__sl_lower');
  a.emit(subImm(4, 3, 48));
  a.b('__sl_digit');
  a.label('__sl_lower');
  a.emit(cmpImm(3, 97));          // 'a'
  a.bcond(COND.LT, '__sl_upper');
  a.emit(cmpImm(3, 122));         // 'z'
  a.bcond(COND.GT, '__sl_upper');
  a.emit(subImm(4, 3, 87));       // 'a' - 10
  a.b('__sl_digit');
  a.label('__sl_upper');
  a.emit(cmpImm(3, 65));          // 'A'
  a.bcond(COND.LT, '__sl_finish');
  a.emit(cmpImm(3, 90));          // 'Z'
  a.bcond(COND.GT, '__sl_finish');
  a.emit(subImm(4, 3, 55));       // 'A' - 10
  a.label('__sl_digit');
  a.emit(cmpReg(4, 2));
  a.bcond(COND.GE, '__sl_finish');
  a.emit(mul(5, 5, 2));
  a.emit(addReg(5, 5, 4));
  a.emit(addImm(0, 0, 1));
  a.b('__sl_digits');
  a.label('__sl_finish');
  a.cbz(1, '__sl_ret');
  a.emit(str(0, 1, 0));           // *endptr = cursor
  a.label('__sl_ret');
  a.cbz(6, '__sl_ret2');
  a.emit(neg(5, 5));
  a.label('__sl_ret2');
  a.emit(movReg(0, 5));
  a.emit(ret());

  // __abs(v) / __labs(v)
  a.label('__abs');
  a.label('__labs');
  a.emit(cmpImm(0, 0));
  a.bcond(COND.GE, '__abs_done');
  a.emit(neg(0, 0));
  a.label('__abs_done');
  a.emit(ret());

  // __malloc_usable_size(ptr): the allocator keeps the requested byte count
  // in the 8-byte header before every block. QuickJS only uses this for
  // memory accounting, so returning the raw request is enough; the pool mark
  // (bit 63) is masked off for UEFI pool blocks.
  a.label('__malloc_usable_size');
  a.emit(cmpImm(0, 0));
  a.bcond(COND.EQ, '__mus_zero');
  a.emit(ldr(0, 0, -8));
  a.movImm(1, 0x7fffffffffffffffn);
  a.emit(andReg(0, 0, 1));
  a.emit(ret());
  a.label('__mus_zero');
  a.movImm(0, 0);
  a.emit(ret());

  // __abort() never returns
  a.label('__abort');
  a.movImm(0, 1);
  a.bl('__exit');
  a.emit(ret());

  // __calloc(n, size) -> zeroed block. Every allocator path (BSS arena,
  // kernel-mmap fallback) hands out pre-zeroed memory, so no memset pass.
  a.label('__calloc');
  a.emit(mul(0, 0, 1));
  a.bl('__malloc');
  a.emit(ret());

  // __realloc(ptr, size) -> resized block (copy-on-grow)
  a.label('__realloc');
  a.emit(subImm(31, 31, 48));
  a.emit(str(0, 31, 0));         // [sp+0]  old pointer
  a.emit(str(1, 31, 8));         // [sp+8]  new size
  a.emit(cmpImm(0, 0));
  a.bcond(COND.EQ, '__re_alloc');
  a.emit(subImm(0, 0, 8));
  a.emit(ldr(3, 0, 0));          // old size from the malloc header
  if (uefi) {
    // Pool blocks mark their header with bit 63 (see __malloc_sys).
    a.movImm(6, 0x7fffffffffffffffn);
    a.emit(andReg(3, 3, 6));
  }
  a.emit(str(3, 31, 16));        // [sp+16] old size
  a.label('__re_alloc');
  a.emit(ldr(0, 31, 8));
  a.bl('__malloc');
  a.emit(str(0, 31, 24));        // [sp+24] new pointer
  a.emit(ldr(1, 31, 0));
  a.emit(cmpImm(1, 0));
  a.bcond(COND.EQ, '__re_done');
  a.emit(ldr(3, 31, 16));
  a.emit(ldr(2, 31, 8));
  a.emit(cmpReg(3, 2));
  a.bcond(COND.LE, '__re_copy');
  a.emit(movReg(3, 2));
  a.label('__re_copy');
  a.emit(ldr(0, 31, 24));
  a.emit(ldr(1, 31, 0));
  a.bl('__memcpy');
  a.label('__re_done');
  a.emit(ldr(0, 31, 24));
  a.emit(addImm(31, 31, 48));
  a.emit(ret());
}

function emitStralloc(a, metaAddr) {
  // __stralloc(n) -> uninitialised bytes from the same bump arena as
  // __malloc, but with no size header and no free-list participation. String
  // data is owned for the life of the image, so a header would be dead
  // bookkeeping; the arena frontier is the only state.
  a.label('__stralloc');
  a.movImm(1, 7);
  a.emit(addReg(1, 1, 0));           // rcx = bytes + 7
  a.movImm(2, -8);
  a.emit(andReg(1, 1, 2));           // rcx = round8(bytes) keeps malloc aligned
  if (metaAddr !== undefined) {
    a.addr(4, metaAddr);
    a.emit(ldr(4, 4, 0));            // rsi = bump
    a.addr(5, metaAddr + 8);
    a.emit(ldr(5, 5, 0));            // rdi = arena end
    a.emit(addReg(6, 4, 1));         // r8 = bump + need
    a.emit(cmpReg(5, 6));
    a.bcond(COND.LT, '__stralloc_slow');
    a.addr(5, metaAddr);
    a.emit(str(6, 5, 0));            // bump = new frontier
    a.emit(movReg(0, 4));            // rax = old bump
    a.emit(ret());
  }
  a.label('__stralloc_slow');
  // No arena (or it is exhausted): use the general heap as a fallback.
  a.bl('__malloc');
  a.emit(ret());
}

function emitMalloc(a, metaAddr, freeAddr, uefi) {
  // Bump-allocating arena first: {bump, end} live in two file-backed data
  // words the ELF writer patches with the BSS tail base/limit, so a heap
  // request is four loads, two stores and one branch — no syscall. Every
  // arena byte is zero on first touch (kernel zero-fills the BSS tail), which
  // preserves the allocator's zero-filled memory contract. Blocks keep the
  // 8-byte size header so realloc still discovers the old length.
  //
  // When the arena is missing or exhausted (MSR_ARENA=0, oversize request,
  // arena drained by leaked allocations) the original mmap path below still
  // handles the request, so behavior never regresses.
  a.label('__malloc');
  a.emit(movReg(10, 0));              // r10 = requested bytes
  a.movImm(1, 7);
  a.emit(addReg(1, 1, 0));            // rcx = bytes + 7
  a.movImm(2, -8);
  a.emit(andReg(1, 1, 2));            // rcx = round8(bytes)
  a.emit(addImm(2, 1, 8));            // rdx = need = header + payload
  if (metaAddr !== undefined) {
    a.addr(4, metaAddr);
    a.emit(ldr(4, 4, 0));             // rsi = bump
    a.addr(5, metaAddr + 8);
    a.emit(ldr(5, 5, 0));             // rdi = arena end
    a.emit(addReg(6, 4, 2));          // r8 = bump + need
    a.emit(cmpReg(5, 6));
    a.bcond(COND.LT, '__malloc_sys'); // end < bump+need -> arena exhausted
    if (freeAddr !== undefined) {
      // Exact-size free list: __free pushes whole blocks onto a per-sizing
      // bucket array (1024 heads) and a malloc of the same rounded size pops
      // the head, so churned blocks get reused without ever growing the
      // arena. Slot index = need>>3, and since heads are 8 bytes apart the
      // slot address is freeBase + need exactly. The popped block keeps the
      // allocator's zero-filled contract (the pop memsets it back to zero)
      // and gets a fresh raw-size header for realloc.
      a.emit(cmpImm(2, 8192));
      a.bcond(COND.GT, '__m_bump');   // bucket array covers need <= 8192
      a.addr(11, freeAddr);
      a.emit(addReg(9, 11, 2));       // r12 = bucket head slot
      a.emit(ldr(8, 9, 0));           // r8 = head block (arena base)
      a.emit(cmpImm(8, 0));
      a.bcond(COND.EQ, '__m_bump');
      a.emit(ldr(6, 8, 8));           // r8' = next in bucket
      a.emit(str(6, 9, 0));           // pop: slot = next
      a.emit(str(10, 8, 0));          // fresh raw-size header at block base
      a.emit(movReg(0, 8));
      a.emit(addImm(0, 0, 8));        // rax = payload (block base + header)
      a.emit(movReg(2, 1));           // rdx = memset count (round8)
      a.movImm(1, 0);                 // rcx = memset value 0
      a.bl('__memset');               // x0 = payload (memset returns dst)
      a.emit(ret());
    }
    a.label('__m_bump');
    a.emit(str(10, 4, 0));            // size header at the block base
    a.addr(5, metaAddr);
    a.emit(str(6, 5, 0));             // bump advances past this block
    a.emit(addImm(0, 4, 8));          // rax = payload (block base + header)
    a.emit(ret());
  }
  a.label('__malloc_sys');
  if (uefi) {
    // Arena exhausted (or disabled): ask Boot Services for a pool block. The
    // size header sets bit 63 so __free can tell pool blocks from arena blocks.
    a.emit(subImm(31, 31, 32));
    a.emit(str(2, 31, 0));             // save need across the firmware call
    a.emit(movReg(0, 2));
    a.bl('__uefi_alloc');              // x0 = zeroed pool block or 0
    a.emit(cmpImm(0, 0));
    a.bcond(COND.EQ, '__m_pool_fail');
    a.emit(ldr(2, 31, 0));             // need
    a.emit(str(2, 0, 0));              // header = need (temporarily)
    a.movImm(6, -9223372036854775808n);
    a.emit(orrReg(2, 2, 6));           // header |= POOL_MARK
    a.emit(str(2, 0, 0));
    a.emit(addImm(0, 0, 8));           // payload follows the 8-byte header
    a.emit(addImm(31, 31, 32));
    a.emit(ret());
    a.label('__m_pool_fail');
    a.movImm(0, 0);
    a.emit(addImm(31, 31, 32));
    a.emit(ret());
    return;
  }
  // Grow the arena: mmap one chunk, publish it as the frontier, then let the
  // ordinary bump path carve the block out of it. One syscall per chunk
  // instead of one per allocation, and the frontier stays the only state:
  // nothing is ever freed, so there is nothing to walk.
  a.emit(subImm(31, 31, 32));
  a.emit(str(10, 31, 0));             // raw size
  a.emit(str(2, 31, 8));              // need = header + rounded payload
  a.movImm(9, 4095);
  a.emit(addReg(0, 2, 9));            // need + 4095
  a.movImm(9, ALLOC_GROW);
  a.emit(addReg(0, 0, 9));            // + one chunk of headroom
  a.movImm(10, 4096);
  a.emit(udiv(9, 0, 10));             // pages
  a.emit(mul(4, 9, 10));              // rsi = len = pages * 4096
  a.emit(str(4, 31, 16));             // chunk length survives the syscall
  a.movImm(5, 0);                     // addr = NULL
  a.movImm(2, 3);                     // PROT_READ|PROT_WRITE
  a.movImm(10, 0x22);                 // MAP_PRIVATE|MAP_ANONYMOUS
  a.movImm(6, -1);                    // fd
  a.movImm(7, 0);                     // offset
  syscall(a, 9);                      // __NR_mmap
  // A user-space address never has the sign bit set, so a negative return is
  // -errno: stop at the allocation site instead of handing back a wild
  // pointer that faults somewhere unrelated.
  a.emit(cmpImm(0, 0));
  a.bcond(COND.LT, '__heap_oom');
  if (metaAddr !== undefined) {
    a.emit(ldr(1, 31, 16));           // chunk length
    a.emit(movReg(4, 0));             // bump = chunk base
    a.addr(5, metaAddr);
    a.emit(str(4, 5, 0));
    a.emit(addReg(6, 4, 1));          // end = base + chunk length
    a.addr(5, metaAddr + 8);
    a.emit(str(6, 5, 0));
    a.emit(ldr(10, 31, 0));           // raw size
    a.emit(ldr(2, 31, 8));            // need
    a.emit(addReg(6, 4, 2));          // bump advances past this block only
    a.emit(addImm(31, 31, 32));
    a.b('__m_bump');                  // header + payload from the new chunk
  } else {
    // No arena metadata at all (a caller that deliberately emitted the
    // allocator without the {bump,end} words): the block owns its mapping.
    a.emit(addImm(31, 31, 32));
    a.movImm(10, 4095);
    a.emit(addReg(0, 0, 10));         // size + 4095
    a.movImm(10, 16);                 // header + alignment slack
    a.emit(addReg(0, 0, 10));
    a.movImm(10, 4096);
    a.emit(udiv(9, 0, 10));           // pages
    a.emit(mul(4, 9, 10));            // rsi = pages * 4096
    a.movImm(5, 0);                   // addr = NULL
    a.movImm(2, 3);                   // PROT_READ|PROT_WRITE
    a.movImm(10, 0x22);               // MAP_PRIVATE|MAP_ANONYMOUS
    a.movImm(6, -1);                  // fd
    a.movImm(7, 0);                   // offset
    syscall(a, 9);                    // __NR_mmap
    a.emit(addImm(0, 0, 16));         // payload starts after the header
    a.emit(stur(3, 0, -8));           // remember the requested size for realloc
    a.emit(ret());
  }
  a.label('__heap_oom');
  a.bl('__abort');                    // out of memory: die at the request
  a.emit(ret());
}

function emitFree(a, freeAddr, uefi) {
  a.label('__free');
  if (uefi) {
    a.emit(cmpImm(0, 0));
    a.bcond(COND.EQ, '__f_done');
    a.emit(movReg(11, 0));
    a.emit(subImm(11, 11, 8));      // r11 = block base
    a.emit(ldr(10, 11, 0));         // size header (bit 63 = pool block)
    a.emit(cmpImm(10, 0));
    a.bcond(COND.LT, '__f_pool');
    if (freeAddr !== undefined) {
      a.movImm(1, 7);
      a.emit(addReg(1, 1, 10));     // rcx = bytes + 7
      a.movImm(2, -8);
      a.emit(andReg(1, 1, 2));      // rcx = round8(bytes)
      a.emit(addImm(2, 1, 8));      // rdx = need
      a.emit(cmpImm(2, 8192));
      a.bcond(COND.GT, '__f_done');
      a.addr(9, freeAddr);
      a.emit(addReg(9, 9, 2));      // bucket head slot
      a.emit(ldr(4, 9, 0));
      a.emit(str(4, 0, 0));
      a.emit(str(11, 9, 0));
    }
    a.b('__f_done');
    a.label('__f_pool');
    a.emit(movReg(0, 11));
    a.bl('__uefi_free');            // BootServices->FreePool(block)
    a.b('__f_done');
  } else if (freeAddr !== undefined) {
    // Push the whole block onto its exact-size bucket. The next pointer
    // overwrites the block's first payload word (the block is dead), and the
    // 8-byte raw-size header in front stays intact so __free can always size
    // the block again. Blocks bigger than the bucket array (need > 8192) and
    // mmap-backed blocks are simply dropped.
    a.emit(cmpImm(0, 0));
    a.bcond(COND.EQ, '__f_done');
    a.emit(movReg(11, 0));
    a.emit(subImm(11, 11, 8));      // r12 = block base
    a.emit(ldr(10, 11, 0));         // raw size header
    a.movImm(1, 7);
    a.emit(addReg(1, 1, 10));       // rcx = bytes + 7
    a.movImm(2, -8);
    a.emit(andReg(1, 1, 2));        // rcx = round8(bytes)
    a.emit(addImm(2, 1, 8));        // rdx = need
    a.emit(cmpImm(2, 8192));
    a.bcond(COND.GT, '__f_done');
    a.addr(9, freeAddr);
    a.emit(addReg(9, 9, 2));        // r11 = bucket head slot
    a.emit(ldr(4, 9, 0));           // rsi = previous head (next link)
    a.emit(str(4, 0, 0));           // [payload] = previous head
    a.emit(str(11, 9, 0));          // slot = this block base
  }
  a.label('__f_done');
  a.emit(ret());
}

function emitSort(a) {
  // __sort8(first, last): insertion sort over 8-byte elements. The compiler
  // stores every scalar, pointer and class value in one machine word, so this
  // covers std::sort over the common container element types.
  a.label('__sort8');
  a.emit(addImm(3, 0, 8));       // p = first + 1 element
  a.label('__s8_outer');
  a.emit(cmpReg(3, 1));
  a.bcond(COND.GE, '__s8_done');
  a.emit(ldr(5, 3, 0));          // key = *p
  a.emit(movReg(4, 3));          // q = p
  a.label('__s8_inner');
  a.emit(cmpReg(4, 0));
  a.bcond(COND.LE, '__s8_place');
  a.emit(ldr(6, 4, -8));         // prev = *(q - 1)
  a.emit(cmpReg(6, 5));
  a.bcond(COND.LE, '__s8_place');
  a.emit(stur(6, 4, 0));         // *q = prev
  a.emit(subImm(4, 4, 8));
  a.b('__s8_inner');
  a.label('__s8_place');
  a.emit(stur(5, 4, 0));         // *q = key
  a.emit(addImm(3, 3, 8));
  a.b('__s8_outer');
  a.label('__s8_done');
  a.emit(ret());
}

function emitIoStubs(a) {
  // UEFI has no POSIX file/socket layer. Keep the labels for source
  // compatibility but fail explicitly with -1 instead of executing a Linux
  // syscall in firmware context.
  const labels = [
    '__open', '__read', '__write', '__close', '__lseek', '__mkdir', '__unlink',
    '__fstat', '__stat', '__lstat', '__getdents',
    '__socket', '__connect', '__clock_gettime', '__nanosleep',
  ];
  for (const name of labels) {
    a.label(name);
    a.movImm(0, -1);
    a.emit(ret());
  }
}

function emitFileIO(a) {
  // Linux file syscalls. Arguments arrive in the source register vocabulary
  // (x0..x2 = rax, rcx, rdx) and must be moved to the SysV syscall registers
  // (rdi, rsi, rdx). The syscall helper sets rax last, so x0 is still live
  // when the first move executes.
  //
  //   __open(path, flags, mode) -> fd
  a.label('__open');
  a.emit(movReg(5, 0));          // rdi = path
  a.emit(movReg(4, 1));          // rsi = flags
  syscall(a, 2);                 // __NR_open
  a.emit(ret());

  //   __read(fd, buf, len) -> bytes
  a.label('__read');
  a.emit(movReg(5, 0));          // rdi = fd
  a.emit(movReg(4, 1));          // rsi = buf
  syscall(a, 0);                 // __NR_read
  a.emit(ret());

  //   __write(fd, buf, len) -> bytes
  a.label('__write');
  a.emit(movReg(5, 0));          // rdi = fd
  a.emit(movReg(4, 1));          // rsi = buf
  syscall(a, 1);                 // __NR_write
  a.emit(ret());

  //   __close(fd) -> status
  a.label('__close');
  a.emit(movReg(5, 0));          // rdi = fd
  syscall(a, 3);                 // __NR_close
  a.emit(ret());

  //   __lseek(fd, offset, whence) -> position
  a.label('__lseek');
  a.emit(movReg(5, 0));          // rdi = fd
  a.emit(movReg(4, 1));          // rsi = offset
  syscall(a, 8);                 // __NR_lseek
  a.emit(ret());

  //   __mkdir(path, mode) -> status
  a.label('__mkdir');
  a.emit(movReg(5, 0));          // rdi = path
  a.emit(movReg(4, 1));          // rsi = mode
  syscall(a, 83);                // __NR_mkdir
  a.emit(ret());

  //   __unlink(path) -> status
  a.label('__unlink');
  a.emit(movReg(5, 0));          // rdi = path
  syscall(a, 87);                // __NR_unlink
  a.emit(ret());

  //   __fstat(fd, statbuf) -> status
  a.label('__fstat');
  a.emit(movReg(5, 0));          // rdi = fd
  a.emit(movReg(4, 1));          // rsi = statbuf
  syscall(a, 5);                 // __NR_fstat
  a.emit(ret());

  //   __stat(path, statbuf) -> status
  a.label('__stat');
  a.emit(movReg(5, 0));          // rdi = path
  a.emit(movReg(4, 1));          // rsi = statbuf
  syscall(a, 4);                 // __NR_stat
  a.emit(ret());

  //   __lstat(path, statbuf) -> status
  a.label('__lstat');
  a.emit(movReg(5, 0));          // rdi = path
  a.emit(movReg(4, 1));          // rsi = statbuf
  syscall(a, 6);                 // __NR_lstat
  a.emit(ret());

  //   __getdents(fd, buf, len) -> bytes
  a.label('__getdents');
  a.emit(movReg(5, 0));          // rdi = fd
  a.emit(movReg(4, 1));          // rsi = buf
  syscall(a, 217);               // __NR_getdents64
  a.emit(ret());
}

function emitNet(a) {
  // Linux socket/time syscalls. Same calling convention as the file block
  // above: source registers x0..x2 map to rdi, rsi, rdx.
  //
  //   __socket(domain, type, protocol) -> fd
  a.label('__socket');
  a.emit(movReg(5, 0));          // rdi = domain
  a.emit(movReg(4, 1));          // rsi = type
  syscall(a, 41);                // __NR_socket
  a.emit(ret());

  //   __connect(fd, addr, addrlen) -> status
  a.label('__connect');
  a.emit(movReg(5, 0));          // rdi = fd
  a.emit(movReg(4, 1));          // rsi = sockaddr
  syscall(a, 42);                // __NR_connect
  a.emit(ret());

  //   __clock_gettime(clockid, timespec) -> status
  a.label('__clock_gettime');
  a.emit(movReg(5, 0));          // rdi = clockid
  a.emit(movReg(4, 1));          // rsi = timespec
  syscall(a, 228);               // __NR_clock_gettime
  a.emit(ret());

  //   __nanosleep(req, rem) -> status
  a.label('__nanosleep');
  a.emit(movReg(5, 0));          // rdi = requested
  a.emit(movReg(4, 1));          // rsi = remaining
  syscall(a, 35);                // __NR_nanosleep
  a.emit(ret());
}

/**
 * Linux syscalls used by the compiled-in surface backend.
 *
 * These stay separate from `io` so a program that never creates a surface does
 * not carry the Wayland transport's syscall wrappers. The C backend calls them
 * through ordinary declarations; the internal argument vocabulary maps x0..x5
 * onto the SysV syscall registers.
 */
function emitSurfaceSyscalls(a) {
  // __sendmsg(fd, msghdr*, flags) -> bytes
  a.label('__sendmsg');
  a.emit(movReg(2, 2));          // rdx = flags (source 2 is already rdx)
  a.emit(movReg(5, 0));
  a.emit(movReg(4, 1));
  syscall(a, 46);

  a.emit(ret());

  // __recvmsg(fd, msghdr*, flags) -> bytes
  a.label('__recvmsg');
  a.emit(movReg(2, 2));
  a.emit(movReg(5, 0));
  a.emit(movReg(4, 1));
  syscall(a, 47);
  a.emit(ret());

  // __poll(pollfd*, nfds, timeout_ms) -> ready count
  a.label('__poll');
  a.emit(movReg(2, 2));
  a.emit(movReg(5, 0));
  a.emit(movReg(4, 1));
  syscall(a, 7);
  a.emit(ret());

  // __memfd_create(name, flags) -> fd
  a.label('__memfd_create');
  a.emit(movReg(5, 0));
  a.emit(movReg(4, 1));
  syscall(a, 319);
  a.emit(ret());

  // __ftruncate(fd, length) -> status
  a.label('__ftruncate');
  a.emit(movReg(5, 0));
  a.emit(movReg(4, 1));
  syscall(a, 77);
  a.emit(ret());

  // __mmap6(addr, len, prot, flags, fd, offset) -> pointer
  // Kernel registers: rdi, rsi, rdx, r10, r8, r9.
  a.label('__mmap6');
  a.emit(movReg(9, 5));          // r9  = offset
  a.emit(movReg(6, 4));          // r8  = fd
  a.emit(movReg(5, 0));          // rdi = addr
  a.emit(movReg(4, 1));          // rsi = len
  a.emit(movReg(10, 3));         // r10 = flags
  syscall(a, 9);
  a.emit(ret());

  // __munmap(addr, len) -> status
  a.label('__munmap');
  a.emit(movReg(5, 0));
  a.emit(movReg(4, 1));
  syscall(a, 11);
  a.emit(ret());
}

function emitMemory(a, wide, flagAddr) {
  //   __memcpy(dst, src, n) -> dst
  // Wide path: one 64-byte block per iteration with ZMM load + store, then a
  // REP MOVSB tail; `< 16` byte sizes keep the simple byte loop. When a
  // feature flag was scraped at startup the wide path is entered through a
  // runtime dispatch, so the same binary stays correct on machines whose AVX-512
  // state is not enabled.
  a.label('__memcpy');
  a.emit(movReg(6, 0));          // r8 = dst (return value)
  a.emit(movReg(5, 0));          // rdi = dst cursor
  a.emit(movReg(4, 1));          // rsi = src cursor
  a.emit(movReg(7, 2));          // r9 = remaining
  if (wide && flagAddr !== undefined) {
    // Runtime dispatch: the probe byte at flagAddr selects the ZMM path.
    a.emit(cmpImm(7, 15));
    a.bcond(COND.LT, '__mc_loop');
    // r10 is the same scratch the byte loop below uses, so generated code
    // (which keeps long-lived values in x3 = rbx) is not disturbed.
    a.addr(10, flagAddr);
    a.emit(ldrb(10, 10, 0));
    a.cbnz(10, '__mc_vec');
    a.b('__mc_rep');             // probe says no ZMM: use the REP fallback
  }
  if (wide) {
    a.emit(cmpImm(7, 15));
    a.bcond(COND.LT, '__mc_loop');
    a.label('__mc_vec');
    // Branch on `remaining < 64`: comparing against 63 would take the block
    // path when exactly 63 bytes remain, subtracting 64 to a negative count
    // and turning the REP tail into a near-4-GiB copy.
    a.emit(cmpImm(7, 64));
    a.bcond(COND.LT, '__mc_tail');
    a.vmovdqu64Load(4, 0);   // zmm0 = [rsi]
    a.vmovdqu64Store(5, 0);  // [rdi] = zmm0
    a.emit(addImm(4, 4, 64));
    a.emit(addImm(5, 5, 64));
    a.emit(subImm(7, 7, 64));
    a.b('__mc_vec');
    a.label('__mc_tail');
    a.vzeroupper();          // clean AVX state for legacy SSE callers
    a.label('__mc_rep');           // (junction when the probe disabled ZMM)
    a.emit(movReg(1, 7));          // rcx = tail count
    a.repMovsb();            // REP MOVSB clears the rest
    a.b('__mc_done');
  }
  a.label('__mc_loop');
  a.emit(cmpImm(7, 0));
  a.bcond(COND.EQ, '__mc_done');
  a.emit(ldrb(10, 4, 0));
  a.emit(strb(10, 5, 0));
  a.emit(addImm(4, 4, 1));
  a.emit(addImm(5, 5, 1));
  a.emit(subImm(7, 7, 1));
  a.b('__mc_loop');
  a.label('__mc_done');
  a.emit(movReg(0, 6));
  a.emit(ret());

  //   __memmove(dst, src, n) -> dst. The allocator never overlaps blocks in
  //   practice, so a forward copy is sufficient.
  a.label('__memmove');
  a.b('__memcpy');

  //   __memset(dst, value, n) -> dst
  a.label('__memset');
  a.emit(movReg(6, 0));          // r8 = dst
  a.emit(movReg(5, 0));          // rdi = cursor
  a.emit(movReg(7, 2));          // r9 = remaining
  if (wide && flagAddr !== undefined) {
    a.emit(cmpImm(7, 15));
    a.bcond(COND.LT, '__ms_loop');
    // r10 is the same scratch the byte loop below uses; see __memcpy above.
    a.addr(10, flagAddr);
    a.emit(ldrb(10, 10, 0));
    a.cbnz(10, '__ms_vb');
    a.b('__ms_rep');
  }
  if (wide) {
    a.emit(cmpImm(7, 15));
    a.bcond(COND.LT, '__ms_loop');
    a.label('__ms_vb');
    // Broadcast the byte value into every lane. The memset value arrives in
    // rcx (x1) and must not be disturbed; xmm0/zmm0 are pure scratch here.
    a.vmovdFromGpr(0, 1);          // xmm0 = value
    a.vpbroadcastb(0, 0);          // zmm0 = value, every lane
    a.label('__ms_vec');
    a.emit(cmpImm(7, 64));
    a.bcond(COND.LT, '__ms_tail');
    a.vmovdqu64Store(5, 0);        // [rdi] = value x64
    a.emit(addImm(5, 5, 64));
    a.emit(subImm(7, 7, 64));
    a.b('__ms_vec');
    a.label('__ms_tail');
    a.vzeroupper();
    a.label('__ms_rep');
    a.emit(movReg(0, 1));          // eax = value (al used by REP STOSB)
    a.emit(movReg(1, 7));          // rcx = tail count
    a.repStosb();
    a.b('__ms_done');
  }
  a.label('__ms_loop');
  a.emit(cmpImm(7, 0));
  a.bcond(COND.EQ, '__ms_done');
  a.emit(strb(1, 5, 0));         // low byte of value
  a.emit(addImm(5, 5, 1));
  a.emit(subImm(7, 7, 1));
  a.b('__ms_loop');
  a.label('__ms_done');
  a.emit(movReg(0, 6));
  a.emit(ret());

  //   __memcmp(a, b, n) -> <0, 0, >0
  a.label('__memcmp');
  a.emit(movReg(6, 0));          // r8 = a cursor
  a.emit(movReg(7, 1));          // r9 = b cursor
  a.emit(movReg(10, 2));         // r10 = remaining
  a.label('__mcmp_loop');
  a.emit(cmpImm(10, 0));
  a.bcond(COND.EQ, '__mcmp_eq');
  a.emit(ldrb(4, 6, 0));
  a.emit(ldrb(5, 7, 0));
  a.emit(cmpReg(4, 5));
  a.bcond(COND.NE, '__mcmp_diff');
  a.emit(addImm(6, 6, 1));
  a.emit(addImm(7, 7, 1));
  a.emit(subImm(10, 10, 1));
  a.b('__mcmp_loop');
  a.label('__mcmp_eq');
  a.movImm(0, 0);
  a.emit(ret());
  a.label('__mcmp_diff');
  a.emit(subReg(0, 4, 5));
  a.emit(ret());
}

function emitExceptionRuntime(a) {
  // x27 = handler-stack pointer, x28 = current exception pointer.
  a.label('__register_handler');
  a.emit(str(0, 27, 0));         // store handler at [x27]
  a.emit(addImm(27, 27, 16));
  a.emit(ret());

  a.label('__unregister_handler');
  a.emit(subImm(27, 27, 16));
  a.emit(ret());

  a.label('__throw_exception');
  a.emit(movReg(28, 0));         // x28 = exception pointer
  a.emit(subImm(27, 27, 16));    // pop handler
  a.emit(ldr(9, 27, 0));
  a.emit(cmpImm(9, 0));
  a.bcond(COND.EQ, '__no_handler');
  a.emit(br(9));                 // jump to handler
  a.label('__no_handler');
  a.movImm(0, 1);
  a.bl('__exit');

  a.label('__get_exception');
  a.emit(movReg(0, 28));
  a.emit(ret());

  a.label('__clear_exception');
  a.movImm(28, 0);
  a.emit(ret());
}

function emitExit(a) {
  a.label('__exit');
  a.emit(movReg(5, 0));          // rdi = status
  syscall(a, 60);                // __NR_exit
  a.emit(ret());                 // unreachable
}
