/**
 * Bytes of headroom requested with each arena growth. The frontier is
 * monotonic: there is no free, so the only state is `bump` and the only
 * operation is "advance it". Growing by a chunk amortises the syscall over
 * thousands of small allocations instead of one mmap per block.
 */
const ALLOC_GROW = 1 << 20;

/**
 * Freestanding runtime shared by the AArch64 and RISC-V backends.
 *
 * The instruction vocabulary is the common encoder pseudo-op API; the caller
 * supplies the target encoder namespace plus a few raw-instruction hooks
 * (`brRaw`, `breakRaw`, `uefiRuntime`). The Linux syscall numbers, frame
 * layout and libc/string/stdlib routines are otherwise identical, so one copy
 * keeps the two backends from drifting.
 *
 * @param {import('../a64/encode.js').Asm} a
 * @param {undefined} [zmmFlagAddr] accepted for x86 signature parity
 * @param {number} [heapMetaAddr]
 * @param {number} [freeAddr]
 * @param {{uefi?:boolean, uart?:boolean, systemTableAddr?:number,
 *   imageHandleAddr?:number, stateAddr?:number, documentAddr?:number,
 *   documentCap?:number}} [runtime]
 * @param {Record<string, Function>} enc target encoder namespace
 * @param {{brRaw?: (reg: number) => number, breakRaw?: () => number,
 *   uefiRuntime?: (a: any, context: any) => void}} [hooks]
 * @returns {void}
 */
export function emitRuntimeShared(a, zmmFlagAddr, heapMetaAddr, freeAddr, runtime = {}, enc, hooks = {}) {
  const {
    COND, addImm, addReg, andReg, cmpImm, cmpReg, fcvtzs, fmovFromGpr, fmul, ldr, ldrb, ldr32,
    ldpPost, ldur, lslImm, movk, movReg, movz, msub, mul, neg, orrReg, ret, scvtf, stp, stpPre,
    str, str32, subImm, subReg, svc, udiv, strb, stur,
  } = enc;
  const { brRaw, breakRaw, uefiRuntime } = hooks;
  // zmmFlagAddr is accepted for signature parity with the x86 backend; the
  // AArch64 runtime has no vector dispatch.
  const uefi = !!runtime.uefi;
  const writeBytes = () => {
    if (uefi) {
      a.bl(runtime.uart ? '__uart_write' : '__uefi_write'); // x1 = buffer, x2 = length
    } else {
      a.movImm(8, 64);               // __NR_write
      a.emit(svc(0));
    }
  };
  // ---- __print_str(x0 = NUL-terminated char*) ------------------------------
  a.label('__print_str');
  a.emit(stpPre(29, 30, 31, -16));
  a.emit(addImm(29, 31, 0));       // mov x29, sp
  a.emit(movReg(1, 0));            // x1 = cursor
  a.label('__ps_len');
  a.emit(ldrb(2, 1, 0));           // ldrb w2, [x1]
  a.cbz(2, '__ps_write');
  a.emit(addImm(1, 1, 1));
  a.b('__ps_len');
  a.label('__ps_write');
  a.emit(subReg(2, 1, 0));         // len = cursor - start
  a.emit(movReg(1, 0));            // buf = start
  a.movImm(0, 1);                  // fd = stdout
  writeBytes();
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());

  // ---- __print_int(x0 = signed 64-bit value) -------------------------------
  a.label('__print_int');
  a.emit(stpPre(29, 30, 31, -16));
  a.emit(addImm(29, 31, 0));       // mov x29, sp
  a.emit(subImm(31, 31, 32));      // digit scratch
  a.emit(addImm(9, 31, 32));       // x9 = one past buffer
  a.emit(movReg(10, 9));           // x10 = write cursor (grows down)
  a.emit(movReg(11, 0));           // x11 = value
  a.movImm(12, 0);                 // negative flag
  a.emit(cmpImm(11, 0));
  a.bcond(COND.GE, '__pi_conv');
  a.emit(neg(11, 11));
  a.movImm(12, 1);
  a.label('__pi_conv');
  a.movImm(13, 10);
  a.label('__pi_loop');
  a.emit(udiv(14, 11, 13));        // q = v / 10
  a.emit(msub(15, 14, 13, 11));    // r = v - q*10
  a.emit(addImm(15, 15, 48));      // '0' + r
  a.emit(subImm(10, 10, 1));
  a.emit(strb(15, 10, 0));
  a.emit(movReg(11, 14));          // v = q
  a.cbnz(11, '__pi_loop');
  a.cbz(12, '__pi_write');
  a.emit(subImm(10, 10, 1));
  a.emit(movz(15, 45));            // '-'
  a.emit(strb(15, 10, 0));
  a.label('__pi_write');
  a.movImm(0, 1);                  // fd = stdout
  a.emit(movReg(1, 10));
  a.emit(subReg(2, 9, 10));
  writeBytes();
  a.emit(addImm(31, 29, 0));       // mov sp, x29
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());

  // ---- __print_char(x0 = character code) -----------------------------------
  a.label('__print_char');
  a.emit(stpPre(29, 30, 31, -16));
  a.emit(addImm(29, 31, 0));
  a.emit(subImm(31, 31, 16));
  a.emit(strb(0, 31, 0));           // store the low byte
  a.emit(addImm(1, 31, 0));         // buf = sp (movReg with 31 would read xzr)
  a.movImm(2, 1);                   // len = 1
  a.movImm(0, 1);                   // fd = stdout
  writeBytes();
  a.emit(addImm(31, 29, 0));        // mov sp, x29
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());

  // ---- __print_uint(x0 = unsigned value) -----------------------------------
  a.label('__print_uint');
  a.emit(subImm(31, 31, 32));
  a.emit(addImm(9, 31, 32));       // x9 = one past buffer
  a.emit(movReg(10, 9));           // x10 = write cursor
  a.movImm(13, 10);
  a.label('__pu_loop');
  a.emit(udiv(14, 0, 13));
  a.emit(msub(15, 14, 13, 0));
  a.emit(addImm(15, 15, 48));
  a.emit(subImm(10, 10, 1));
  a.emit(strb(15, 10, 0));
  a.emit(movReg(0, 14));
  a.cbnz(0, '__pu_loop');
  a.movImm(0, 1);
  a.emit(movReg(1, 10));
  a.emit(subReg(2, 9, 10));
  writeBytes();
  a.emit(addImm(31, 31, 32));
  a.emit(ret());

  // ---- __print_hex / __print_HEX(x0 = value) -------------------------------
  a.label('__print_hex');
  a.movImm(12, 0);                 // lowercase flag
  a.b('__ph_start');
  a.label('__print_HEX');
  a.movImm(12, 1);
  a.label('__ph_start');
  a.emit(subImm(31, 31, 32));
  a.emit(addImm(9, 31, 32));
  a.emit(movReg(10, 9));
  a.movImm(13, 16);
  a.label('__ph_loop');
  a.emit(udiv(14, 0, 13));
  a.emit(msub(15, 14, 13, 0));
  a.emit(cmpImm(15, 10));
  a.bcond(COND.LT, '__ph_digit');
  a.emit(cmpImm(12, 0));
  a.bcond(COND.EQ, '__ph_lower');
  a.emit(addImm(15, 15, 55));      // 'A' - 10
  a.b('__ph_store');
  a.label('__ph_lower');
  a.emit(addImm(15, 15, 87));      // 'a' - 10
  a.b('__ph_store');
  a.label('__ph_digit');
  a.emit(addImm(15, 15, 48));
  a.label('__ph_store');
  a.emit(subImm(10, 10, 1));
  a.emit(strb(15, 10, 0));
  a.emit(movReg(0, 14));
  a.cbnz(0, '__ph_loop');
  a.movImm(0, 1);
  a.emit(movReg(1, 10));
  a.emit(subReg(2, 9, 10));
  writeBytes();
  a.emit(addImm(31, 31, 32));
  a.emit(ret());

  // ---- __print_oct(x0 = value) ---------------------------------------------
  a.label('__print_oct');
  a.emit(subImm(31, 31, 32));
  a.emit(addImm(9, 31, 32));
  a.emit(movReg(10, 9));
  a.movImm(13, 8);
  a.label('__po_loop');
  a.emit(udiv(14, 0, 13));
  a.emit(msub(15, 14, 13, 0));
  a.emit(addImm(15, 15, 48));
  a.emit(subImm(10, 10, 1));
  a.emit(strb(15, 10, 0));
  a.emit(movReg(0, 14));
  a.cbnz(0, '__po_loop');
  a.movImm(0, 1);
  a.emit(movReg(1, 10));
  a.emit(subReg(2, 9, 10));
  writeBytes();
  a.emit(addImm(31, 31, 32));
  a.emit(ret());

  // ---- __print_ptr(x0 = address) -------------------------------------------
  a.label('__print_ptr');
  a.emit(subImm(31, 31, 32));
  a.emit(str(0, 31, 16));          // save the value across the syscall
  a.movImm(1, 48);                 // '0'
  a.emit(strb(1, 31, 0));
  a.movImm(1, 120);                // 'x'
  a.emit(strb(1, 31, 1));
  a.movImm(0, 1);
  a.emit(movReg(1, 31));
  a.movImm(2, 2);
  writeBytes();
  a.emit(ldr(0, 31, 16));
  a.emit(addImm(31, 31, 32));
  a.b('__print_hex');

  // ---- __print_float(x0 = double bits, x1 = fractional digits) -------------
  a.label('__print_float');
  a.emit(subImm(31, 31, 80));
  a.emit(addImm(9, 31, 80));       // x9 = one past buffer
  a.emit(movReg(10, 9));           // x10 = write cursor
  a.emit(fmovFromGpr(0, 0));       // d0 = value
  a.movImm(13, 1);                 // pow10 = 10^precision
  a.emit(movReg(11, 1));
  a.label('__pf_pow');
  a.cbz(11, '__pf_scaled');
  a.movImm(14, 10);
  a.emit(mul(13, 13, 14));
  a.emit(subImm(11, 11, 1));
  a.b('__pf_pow');
  a.label('__pf_scaled');
  a.emit(scvtf(1, 13));            // d1 = (double)pow10
  a.emit(fmul(0, 0, 1));
  a.emit(fcvtzs(0, 0));            // scaled integer (truncated)
  a.movImm(12, 0);                 // negative flag
  a.emit(cmpImm(0, 0));
  a.bcond(COND.GE, '__pf_abs');
  a.emit(neg(0, 0));
  a.movImm(12, 1);
  a.label('__pf_abs');
  a.emit(movReg(11, 1));           // fractional digit count
  a.movImm(13, 10);
  a.cbz(11, '__pf_int');
  a.label('__pf_frac');
  a.emit(udiv(14, 0, 13));
  a.emit(msub(15, 14, 13, 0));
  a.emit(addImm(15, 15, 48));
  a.emit(subImm(10, 10, 1));
  a.emit(strb(15, 10, 0));
  a.emit(movReg(0, 14));
  a.emit(subImm(11, 11, 1));
  a.cbnz(11, '__pf_frac');
  a.movImm(15, 46);                // '.'
  a.emit(subImm(10, 10, 1));
  a.emit(strb(15, 10, 0));
  a.label('__pf_int');
  a.movImm(13, 10);
  a.label('__pf_iloop');
  a.emit(udiv(14, 0, 13));
  a.emit(msub(15, 14, 13, 0));
  a.emit(addImm(15, 15, 48));
  a.emit(subImm(10, 10, 1));
  a.emit(strb(15, 10, 0));
  a.emit(movReg(0, 14));
  a.cbnz(0, '__pf_iloop');
  a.cbz(12, '__pf_write');
  a.movImm(15, 45);                // '-'
  a.emit(subImm(10, 10, 1));
  a.emit(strb(15, 10, 0));
  a.label('__pf_write');
  a.movImm(0, 1);
  a.emit(movReg(1, 10));
  a.emit(subReg(2, 9, 10));
  writeBytes();
  a.emit(addImm(31, 31, 80));
  a.emit(ret());

  // ---- __strcat(x0 = dst, x1 = NUL-terminated src) -> x0 = new dst --------
  a.label('__strcat');
  a.emit(movReg(2, 0));            // p = dst
  a.label('__sc_copy');
  a.emit(ldrb(3, 1, 0));
  a.cbz(3, '__sc_done');
  a.emit(strb(3, 2, 0));
  a.emit(addImm(1, 1, 1));
  a.emit(addImm(2, 2, 1));
  a.b('__sc_copy');
  a.label('__sc_done');
  a.emit(strb(31, 2, 0));          // NUL-terminate
  a.emit(movReg(0, 2));
  a.emit(ret());

  // ---- __intcat(x0 = dst, x1 = value) -> x0 = new dst ---------------------
  a.label('__intcat');
  a.emit(stpPre(29, 30, 31, -16));
  a.emit(addImm(29, 31, 0));
  a.emit(subImm(31, 31, 64));
  a.emit(stur(19, 29, -16));       // save callee-saved x19
  a.emit(movReg(19, 0));           // dst
  a.emit(movReg(11, 1));           // value
  a.movImm(12, 0);                 // negative flag
  a.emit(cmpImm(11, 0));
  a.bcond(COND.GE, '__ic_conv');
  a.emit(neg(11, 11));
  a.movImm(12, 1);
  a.label('__ic_conv');
  a.emit(addImm(9, 31, 40));       // digits end
  a.emit(movReg(10, 9));           // cursor
  a.movImm(13, 10);
  a.label('__ic_loop');
  a.emit(udiv(14, 11, 13));
  a.emit(msub(15, 14, 13, 11));
  a.emit(addImm(15, 15, 48));
  a.emit(subImm(10, 10, 1));
  a.emit(strb(15, 10, 0));
  a.emit(movReg(11, 14));
  a.cbnz(11, '__ic_loop');
  a.cbz(12, '__ic_copy');
  a.emit(subImm(10, 10, 1));
  a.emit(movz(15, 45));
  a.emit(strb(15, 10, 0));
  a.label('__ic_copy');
  a.emit(cmpReg(10, 9));
  a.bcond(COND.GE, '__ic_done');
  a.emit(ldrb(3, 10, 0));
  a.emit(strb(3, 19, 0));
  a.emit(addImm(10, 10, 1));
  a.emit(addImm(19, 19, 1));
  a.b('__ic_copy');
  a.label('__ic_done');
  a.emit(strb(31, 19, 0));
  a.emit(movReg(0, 19));
  a.emit(ldur(19, 29, -16));
  a.emit(addImm(31, 29, 0));
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());

  // ---- __strcmp(x0, x1) -> 0 if equal, else nonzero -----------------------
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

  // ---- __strlen(x0 = NUL-terminated string) -> x0 = length ----------------
  a.label('__strlen');
  a.emit(movReg(1, 0));
  a.label('__sl_loop');
  a.emit(ldrb(2, 1, 0));
  a.cbz(2, '__sl_done');
  a.emit(addImm(1, 1, 1));
  a.b('__sl_loop');
  a.label('__sl_done');
  a.emit(subReg(0, 1, 0));
  a.emit(ret());

  // ---- __js_strcmp(d1, l1, d2, l2) -> negative / zero / positive ----------
  // Explicit lengths keep the comparison independent of NUL bytes.
  a.label('__js_strcmp');
  a.emit(movReg(6, 0));             // x6 = d1 cursor
  a.emit(movReg(7, 2));             // x7 = d2 cursor
  a.emit(cmpReg(1, 3));
  a.bcond(COND.LT, '__jsc_min1');
  a.emit(movReg(4, 3));             // x4 = l2 (shorter or equal)
  a.b('__jsc_loop');
  a.label('__jsc_min1');
  a.emit(movReg(4, 1));             // x4 = l1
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
  // RISC-V's `bcond` consumes the pending comparison, so re-issue it.
  a.emit(cmpReg(1, 3));
  a.bcond(COND.LT, '__jsc_less');
  a.movImm(0, 1);
  a.emit(ret());
  a.label('__jsc_less');
  a.movImm(0, -1);
  a.emit(ret());
  a.label('__jsc_eq');
  a.movImm(0, 0);
  a.emit(ret());

  emitLibcStrings(a, enc);
  emitLibcStdlib(a, enc, uefi);
  emitMemory(a, enc);
  emitSort(a, enc);
  if (!uefi) emitLinuxSyscalls(a, enc);

  // ---- __stralloc(x0 = bytes) -> x0 = uninitialised bytes ------------------
  // A raw bump allocation for string data: no header, no free list. It shares
  // the malloc arena frontier so both allocators see one monotonic pointer.
  a.label('__stralloc');
  a.movImm(1, 7);
  a.emit(addReg(1, 1, 0));          // x1 = bytes + 7
  a.movImm(2, -8);
  a.emit(andReg(1, 1, 2));          // x1 = round8(bytes)
  if (heapMetaAddr !== undefined) {
    a.addr(4, heapMetaAddr);
    a.emit(ldr(4, 4, 0));           // x4 = bump
    a.addr(5, heapMetaAddr + 8);
    a.emit(ldr(5, 5, 0));           // x5 = arena end
    a.emit(addReg(6, 4, 1));        // x6 = bump + need
    a.emit(cmpReg(5, 6));
    a.bcond(COND.LT, '__stralloc_slow');
    a.addr(5, heapMetaAddr);
    a.emit(str(6, 5, 0));           // bump = new frontier
    a.emit(movReg(0, 4));           // x0 = old bump
    a.emit(ret());
  }
  a.label('__stralloc_slow');
  // No arena (or it is exhausted): use the general heap as a fallback. x30
  // must survive the call: the bare ret below pops the link register and bl
  // clobbers it (same reason __calloc keeps a frame).
  a.emit(stpPre(29, 30, 31, -16));
  a.bl('__malloc');
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());

  // ---- __malloc(x0 = size) -> x0 = pointer --------------------------------
  // Bump-allocating arena first: {bump, end} live in two file-backed data
  // words the ELF writer patches with the BSS tail base/limit, so a heap
  // request is four loads, two stores and one branch — no syscall. Every
  // arena byte is zero on first touch (kernel zero-fills the BSS tail), which
  // preserves the zero-filled memory contract. Blocks keep the 8-byte size
  // header so realloc still discovers the old length. On exhaustion (or when
  // no arena was configured) the original mmap path below still handles the
  // request, so behavior never regresses.
  a.label('__malloc');
  a.emit(movReg(10, 0));             // x10 = requested bytes
  a.movImm(1, 7);
  a.emit(addReg(1, 1, 0));           // x1 = bytes + 7
  a.movImm(2, -8);
  a.emit(andReg(1, 1, 2));           // x1 = round8(bytes)
  a.emit(addImm(2, 1, 8));           // x2 = need = header + payload
  if (heapMetaAddr !== undefined) {
    a.addr(4, heapMetaAddr);
    a.emit(ldr(4, 4, 0));            // x4 = bump
    a.addr(5, heapMetaAddr + 8);
    a.emit(ldr(5, 5, 0));            // x5 = arena end
    a.emit(addReg(6, 4, 2));         // x6 = bump + need
    a.emit(cmpReg(5, 6));
    a.bcond(COND.LT, '__malloc_sys'); // end < bump+need -> arena exhausted
    if (freeAddr !== undefined) {
      // Exact-size free list (see the x86 backend for the full narrative):
      // bucket head slot lives at freeAddr + need because slots are 8-byte
      // stride and the index is need>>3. Popped blocks are re-zeroed so the
      // zero-filled contract survives every reuse.
      a.emit(cmpImm(2, 8191));
      a.bcond(COND.GT, '__m_bump');   // bucket array covers need <= 8192 (imm12 keeps 12 bits)
      a.addr(11, freeAddr);
      a.emit(addReg(9, 11, 2));       // x9 = bucket head slot
      a.emit(ldr(8, 9, 0));           // x8 = head block (arena base)
      a.emit(cmpImm(8, 0));
      a.bcond(COND.EQ, '__m_bump');
      a.emit(ldr(6, 8, 8));           // x6 = next in bucket
      a.emit(str(6, 9, 0));           // pop: slot = next
      a.emit(str(10, 8, 0));          // fresh raw-size header at block base
      a.emit(addImm(0, 8, 8));        // x0 = payload (block base + header)
      // bl clobbers x30 and this arena path keeps no frame; pop must survive
      // the memset call, so the link register goes on the stack around it.
      a.emit(stpPre(29, 30, 31, -16));
      a.emit(movReg(2, 1));           // x2 = memset count (round8)
      a.movImm(1, 0);                 // x1 = memset value 0
      a.bl('__memset');               // x0 = payload (memset returns dst)
      a.emit(ldpPost(29, 30, 31, 16));
      a.emit(ret());
    }
    a.label('__m_bump');
    a.emit(str(10, 4, 0));            // size header at the block base
    a.addr(5, heapMetaAddr);
    a.emit(str(6, 5, 0));            // bump advances past this block
    a.emit(addImm(0, 4, 8));         // x0 = payload (block base + header)
    a.emit(ret());
  }
  a.label('__malloc_sys');
  if (uefi) {
    // Arena exhausted (or disabled): Boot Services pool block. Bit 63 in the
    // size header marks the block as pool-backed so __free can FreePool it.
    a.emit(stpPre(29, 30, 31, -16));
    a.emit(addImm(29, 31, 0));
    a.emit(subImm(31, 31, 16));
    a.emit(str(2, 31, 0));           // need
    a.emit(movReg(0, 2));
    a.bl('__uefi_alloc');            // x0 = zeroed block or 0
    a.cbz(0, '__m_pool_fail');
    a.emit(ldr(2, 31, 0));
    a.emit(str(2, 0, 0));            // size header
    a.movImm(9, -9223372036854775808n);
    a.emit(orrReg(2, 2, 9));         // header |= POOL_MARK
    a.emit(str(2, 0, 0));
    a.emit(addImm(0, 0, 8));         // payload after the 8-byte header
    a.emit(addImm(31, 29, 0));
    a.emit(ldpPost(29, 30, 31, 16));
    a.emit(ret());
    a.label('__m_pool_fail');
    a.movImm(0, 0);
    a.emit(addImm(31, 29, 0));
    a.emit(ldpPost(29, 30, 31, 16));
    a.emit(ret());
  } else if (heapMetaAddr !== undefined) {
  // Grow the arena: one mmap per chunk, then resume the bump path so the
  // block is carved out of the new chunk. The frontier stays the only state;
  // nothing is ever freed, so there is nothing to walk.
  // 48-byte frame: fp/lr occupy 0..15, so the saved values live at 16..39.
  a.emit(stpPre(29, 30, 31, -48));
  a.emit(addImm(29, 31, 0));
  a.emit(str(10, 29, 16));          // raw size
  a.emit(str(2, 29, 24));           // need = header + rounded payload
  a.movImm(9, 4095);
  a.emit(addReg(1, 2, 9));          // need + 4095
  a.movImm(9, ALLOC_GROW);
  a.emit(addReg(1, 1, 9));          // + one chunk of headroom
  a.movImm(10, 4096);
  a.emit(udiv(11, 1, 10));          // pages
  a.emit(mul(1, 11, 10));           // len = pages * 4096
  a.emit(str(1, 29, 32));           // chunk length
  a.movImm(0, 0);                   // addr = NULL
  a.movImm(2, 3);                   // PROT_READ | PROT_WRITE
  a.movImm(3, 0x22);                // MAP_PRIVATE | MAP_ANONYMOUS
  a.movImm(4, -1);                  // fd = -1
  a.movImm(5, 0);                   // offset
  a.movImm(8, 222);                 // __NR_mmap
  a.emit(svc(0));
  // User addresses are positive, so a negative return is -errno: die at the
  // request instead of returning a wild pointer.
  a.emit(cmpImm(0, 0));
  a.bcond(COND.LT, '__heap_oom');
  a.emit(ldr(1, 29, 32));           // chunk length
  a.emit(movReg(4, 0));             // bump = chunk base
  a.addr(5, heapMetaAddr);
  a.emit(str(4, 5, 0));
  a.emit(addReg(6, 4, 1));          // end = base + chunk length
  a.addr(5, heapMetaAddr + 8);
  a.emit(str(6, 5, 0));
  a.emit(ldr(10, 29, 16));          // raw size
  a.emit(ldr(2, 29, 24));           // need
  a.emit(addReg(6, 4, 2));          // bump advances past this block only
  a.emit(addImm(31, 29, 0));
  a.emit(ldpPost(29, 30, 31, 48));
  a.b('__m_bump');                  // header + payload from the new chunk
  a.label('__heap_oom');
  a.bl('__abort');                  // out of memory: die at the request
  a.emit(ret());
  } else {
  a.emit(movReg(0, 10));             // x0 = requested bytes
  // No arena metadata: the block owns its mapping. An 8-byte size header
  // precedes the payload so realloc can discover the old length.
  a.emit(stpPre(29, 30, 31, -16));
  a.emit(addImm(29, 31, 0));
  a.emit(subImm(31, 31, 16));
  a.emit(str(0, 31, 0));            // requested size
  a.movImm(9, 4095);
  a.emit(addReg(0, 0, 9));          // size + 4095
  a.movImm(9, 16);                  // slack for the 8-byte header and alignment
  a.emit(addReg(0, 0, 9));
  a.movImm(10, 4096);
  a.emit(udiv(11, 0, 10));          // pages
  a.emit(mul(1, 11, 10));           // len = pages * 4096
  a.movImm(0, 0);                   // addr = NULL
  a.movImm(2, 3);                   // PROT_READ | PROT_WRITE
  a.movImm(3, 0x22);                // MAP_PRIVATE | MAP_ANONYMOUS
  a.movImm(4, -1);                  // fd = -1
  a.movImm(5, 0);                   // offset
  a.movImm(8, 222);                 // __NR_mmap
  a.emit(svc(0));
  a.emit(addImm(0, 0, 16));         // payload starts after the header
  a.emit(ldr(9, 31, 0));
  a.emit(stur(9, 0, -8));           // remember the requested size for realloc
  a.emit(addImm(31, 29, 0));
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());
  }

  // ---- __free(x0 = pointer) ------------------------------------------------
  // Pushes the block onto its exact-size free-list bucket (the matching pop
  // lives inside __malloc). Blocks larger than the bucket array are dropped;
  // without a freelist this stays a no-op as before.
  a.label('__free');
  if (uefi) {
    a.emit(cmpImm(0, 0));
    a.bcond(COND.EQ, '__f_done');
    a.emit(movReg(11, 0));
    a.emit(subImm(11, 11, 8));       // x11 = block base
    a.emit(ldr(10, 11, 0));          // size header (bit 63 = pool block)
    a.emit(cmpImm(10, 0));
    a.bcond(COND.LT, '__f_pool');
    if (freeAddr !== undefined) {
      a.movImm(1, 7);
      a.emit(addReg(1, 1, 10));      // round8(bytes)
      a.movImm(2, -8);
      a.emit(andReg(1, 1, 2));
      a.emit(addImm(2, 1, 8));
      a.emit(cmpImm(2, 8191));
      a.bcond(COND.GT, '__f_done');
      a.addr(9, freeAddr);
      a.emit(addReg(9, 9, 2));
      a.emit(ldr(4, 9, 0));
      a.emit(str(4, 0, 0));
      a.emit(str(11, 9, 0));
    }
    a.b('__f_done');
    a.label('__f_pool');
    a.emit(movReg(0, 11));
    a.bl('__uefi_free');             // BootServices->FreePool(block)
  } else if (freeAddr !== undefined) {
    a.emit(cmpImm(0, 0));
    a.bcond(COND.EQ, '__f_done');
    a.emit(movReg(11, 0));
    a.emit(subImm(11, 11, 8));       // x11 = block base
    a.emit(ldr(10, 11, 0));          // raw size header
    a.movImm(1, 7);
    a.emit(addReg(1, 1, 10));        // x1 = bytes + 7
    a.movImm(2, -8);
    a.emit(andReg(1, 1, 2));         // x1 = round8(bytes)
    a.emit(addImm(2, 1, 8));         // x2 = need
    a.emit(cmpImm(2, 8191));
    a.bcond(COND.GT, '__f_done');
    a.addr(9, freeAddr);
    a.emit(addReg(9, 9, 2));         // x9 = bucket head slot
    a.emit(ldr(4, 9, 0));            // x4 = previous head (next link)
    a.emit(str(4, 0, 0));            // [payload] = previous head
    a.emit(str(11, 9, 0));           // slot = this block base
  }
  a.label('__f_done');
  a.emit(ret());

  // ---- Exception handling runtime -------------------------------------------
  // Exception handler stack: stores (handler_addr, frame_ptr) pairs
  // x27 = handler stack pointer (grows down)
  // x28 = current exception pointer (or 0 if none)
  
  // Initialize exception handler stack at startup
  // x27 will be set to point to a handler stack area
  
  // __register_handler(x0 = handler_addr)
  // Pushes a handler onto the exception handler stack (grows upward)
  // x27 points to current top (initially base address)
  a.label('__register_handler');
  // Save handler address at [x27]
  a.emit(str(0, 27, 0));             // store handler at [x27]
  a.emit(addImm(27, 27, 16));        // x27 += 16 (move to next slot)
  a.emit(ret());

  // __unregister_handler()
  // Pops the top handler from the stack
  a.label('__unregister_handler');
  a.emit(subImm(27, 27, 16));        // x27 -= 16 (move back)
  a.emit(ret());

  // __throw_exception(x0 = exception_ptr)
  // Throws an exception by finding the appropriate handler and jumping to it
  a.label('__throw_exception');
  a.emit(movReg(28, 0));              // x28 = exception pointer
  // Check if we have any handlers (x27 should be > base address)
  // We'll check by trying to load the handler address
  a.emit(subImm(27, 27, 16));        // x27 -= 16 (pop to get handler)
  a.emit(ldr(9, 27, 0));             // x9 = handler address from [x27]
  a.emit(cmpImm(9, 0));
  a.bcond(COND.EQ, '__no_handler');   // no handler, terminate
  // Jump to handler (frame pointer is already correct since catch is in same function)
  a.emit(brRaw(9));                 // br x9
  a.label('__no_handler');
  // No handler found, exit with code 1
  a.movImm(0, 1);
  a.bl('__exit');

  // __get_exception() -> x0 = current exception
  a.label('__get_exception');
  a.emit(movReg(0, 28));
  a.emit(ret());

  // __clear_exception()
  a.label('__clear_exception');
  a.emit(movz(28, 0));
  a.emit(ret());

  if (runtime.documentAddr !== undefined) {
    emitDocument(a, enc, runtime.documentAddr, runtime.documentCap || 8192);
  }
  if (uefi) {
    uefiRuntime(a, runtime);
  } else {
    // ---- __exit(x0 = status) ----------------------------------------------
    a.label('__exit');
    a.movImm(8, 93);               // __NR_exit
    a.emit(svc(0));
    a.emit(breakRaw());            // brk #0 (unreachable)
  }
}

/** `document` in-memory text buffer (first word = length, then bytes). */
function emitDocument(a, enc, docAddr, cap) {
  const {
    COND, addImm, addReg, andReg, cmpImm, cmpReg, fcvtzs, fmovFromGpr, fmul, ldr, ldrb, ldr32,
    ldpPost, ldur, lslImm, movk, movReg, movz, msub, mul, neg, orrReg, ret, scvtf, stp, stpPre,
    str, str32, subImm, subReg, svc, udiv, strb, stur,
  } = enc;
  a.label('__doc_clear');
  a.addr(0, docAddr);
  a.movImm(1, 0);
  a.emit(str(1, 0, 0));
  a.emit(strb(1, 0, 8));
  a.emit(ret());

  a.label('__doc_text');
  a.addr(0, docAddr + 8);
  a.emit(ret());

  a.label('__doc_write');
  a.label('__doc_append');
  a.addr(1, docAddr);
  a.emit(ldr(2, 1, 0));            // x2 = length
  a.emit(addImm(3, 1, 8));         // x3 = data base
  a.emit(addReg(3, 3, 2));         // x3 = data base + length
  a.movImm(6, Math.max(0, cap - 9));
  a.label('__doc_append_loop');
  a.emit(ldrb(4, 0, 0));
  a.cbz(4, '__doc_append_done');
  a.emit(cmpReg(2, 6));
  a.bcond(COND.CS, '__doc_append_done');
  a.emit(strb(4, 3, 0));
  a.emit(addImm(0, 0, 1));
  a.emit(addImm(3, 3, 1));
  a.emit(addImm(2, 2, 1));
  a.b('__doc_append_loop');
  a.label('__doc_append_done');
  a.emit(strb(31, 3, 0));
  a.addr(1, docAddr);
  a.emit(str(2, 1, 0));
  a.emit(ret());

  a.label('__doc_writeln');
  a.emit(stpPre(29, 30, 31, -16));
  a.emit(addImm(29, 31, 0));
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

  a.label('__doc_set_text');
  a.emit(stpPre(29, 30, 31, -16));
  a.emit(addImm(29, 31, 0));
  a.emit(subImm(31, 31, 64));
  a.emit(str(0, 31, 32));
  a.bl('__doc_clear');
  a.emit(ldr(0, 31, 32));
  a.bl('__doc_append');
  a.emit(addImm(31, 29, 0));
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());
}

/** C string helpers implemented by the freestanding runtime. */
function emitLibcStrings(a, enc) {
  const {
    COND, addImm, addReg, andReg, cmpImm, cmpReg, fcvtzs, fmovFromGpr, fmul, ldr, ldrb, ldr32,
    ldpPost, ldur, lslImm, movk, movReg, movz, msub, mul, neg, orrReg, ret, scvtf, stp, stpPre,
    str, str32, subImm, subReg, svc, udiv, strb, stur,
  } = enc;
  // __strcpy(dst, src) -> dst
  a.label('__strcpy');
  a.emit(movReg(2, 0));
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
  a.emit(movReg(3, 0));
  a.emit(movReg(4, 1));
  a.emit(movReg(5, 2));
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

  // __strcat_c(dst, src) -> dst (append at the end of dst)
  a.label('__strcat_c');
  a.emit(movReg(2, 0));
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
  a.emit(movReg(3, 0));
  a.label('__sncat_find');
  a.emit(ldrb(6, 3, 0));
  a.cbz(6, '__sncat_copy_start');
  a.emit(addImm(3, 3, 1));
  a.b('__sncat_find');
  a.label('__sncat_copy_start');
  a.emit(movReg(4, 1));
  a.emit(movReg(5, 2));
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
  a.emit(movReg(3, 0));
  a.emit(movReg(4, 1));
  a.emit(movReg(5, 2));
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
  a.movImm(2, 0);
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
  a.emit(movReg(3, 1));
  a.emit(ldrb(7, 3, 0));
  a.cbz(7, '__sstr_empty');
  a.label('__sstr_outer');
  a.emit(ldrb(6, 0, 0));
  a.cbz(6, '__sstr_none');
  a.emit(movReg(4, 0));
  a.emit(movReg(5, 3));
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
  a.emit(ret());                    // x0 points at the match
  a.label('__sstr_empty');
  a.emit(ret());
  a.label('__sstr_none');
  a.movImm(0, 0);
  a.emit(ret());

  // __strdup(s) -> newly allocated copy
  a.label('__strdup');
  a.emit(stpPre(29, 30, 31, -16));
  a.emit(addImm(29, 31, 0));
  a.emit(subImm(31, 31, 32));
  a.emit(str(0, 31, 0));            // source
  a.bl('__strlen');
  a.emit(addImm(0, 0, 1));
  a.emit(str(0, 31, 8));            // size
  a.bl('__malloc');
  a.emit(str(0, 31, 16));           // result
  a.emit(ldr(1, 31, 0));
  a.emit(ldr(0, 31, 16));
  a.bl('__strcpy');
  a.emit(ldr(0, 31, 16));
  a.emit(addImm(31, 29, 0));
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());

  // __memchr(s, c, n) -> pointer to first c in n bytes, or NULL
  a.label('__memchr');
  a.emit(movReg(3, 0));
  a.emit(movReg(4, 2));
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

/** C stdlib helpers implemented by the freestanding runtime. */
function emitLibcStdlib(a, enc, uefi) {
  const {
    COND, addImm, addReg, andReg, cmpImm, cmpReg, fcvtzs, fmovFromGpr, fmul, ldr, ldrb, ldr32,
    ldpPost, ldur, lslImm, movk, movReg, movz, msub, mul, neg, orrReg, ret, scvtf, stp, stpPre,
    str, str32, subImm, subReg, svc, udiv, strb, stur,
  } = enc;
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

  // __abort() never returns
  a.label('__abort');
  a.movImm(0, 1);
  a.bl('__exit');
  a.emit(ret());

  // __calloc(n, size) -> zeroed block. Every allocator path (BSS arena,
  // kernel-mmap fallback) hands out pre-zeroed memory, so no memset pass.
  // x30 must be saved around the internal call: the bare ret below pops the
  // link register, and bl clobbers it (same reason __realloc keeps a frame).
  a.label('__calloc');
  a.emit(stpPre(29, 30, 31, -16));
  a.emit(mul(0, 0, 1));
  a.bl('__malloc');
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());

  // __realloc(ptr, size) -> resized block (copy-on-grow)
  a.label('__realloc');
  a.emit(stpPre(29, 30, 31, -16));
  a.emit(addImm(29, 31, 0));
  a.emit(subImm(31, 31, 48));
  a.emit(str(0, 31, 0));             // old pointer
  a.emit(str(1, 31, 8));             // new size
  a.emit(cmpImm(0, 0));
  a.bcond(COND.EQ, '__re_alloc');
  a.emit(subImm(0, 0, 8));
  a.emit(ldr(3, 0, 0));              // old size from the header
  if (uefi) {
    a.movImm(9, 0x7fffffffffffffffn);
    a.emit(andReg(3, 3, 9));         // clear the pool marker
  }
  a.emit(str(3, 31, 16));
  a.label('__re_alloc');
  a.emit(ldr(0, 31, 8));
  a.bl('__malloc');
  a.emit(str(0, 31, 24));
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
  a.emit(addImm(31, 29, 0));
  a.emit(ldpPost(29, 30, 31, 16));
  a.emit(ret());
}

/** Insertion sort over 8-byte elements, used by std::sort. */
function emitSort(a, enc) {
  const {
    COND, addImm, addReg, andReg, cmpImm, cmpReg, fcvtzs, fmovFromGpr, fmul, ldr, ldrb, ldr32,
    ldpPost, ldur, lslImm, movk, movReg, movz, msub, mul, neg, orrReg, ret, scvtf, stp, stpPre,
    str, str32, subImm, subReg, svc, udiv, strb, stur,
  } = enc;
  a.label('__sort8');
  a.emit(addImm(3, 0, 8));            // p = first + 1 element
  a.label('__s8_outer');
  a.emit(cmpReg(3, 1));
  a.bcond(COND.GE, '__s8_done');
  a.emit(ldr(5, 3, 0));               // key = *p
  a.emit(movReg(4, 3));               // q = p
  a.label('__s8_inner');
  a.emit(cmpReg(4, 0));
  a.bcond(COND.LE, '__s8_place');
  a.emit(ldr(6, 4, -8));              // prev = *(q - 1)
  a.emit(cmpReg(6, 5));
  a.bcond(COND.LE, '__s8_place');
  a.emit(stur(6, 4, 0));              // *q = prev
  a.emit(subImm(4, 4, 8));
  a.b('__s8_inner');
  a.label('__s8_place');
  a.emit(stur(5, 4, 0));              // *q = key
  a.emit(addImm(3, 3, 8));
  a.b('__s8_outer');
  a.label('__s8_done');
  a.emit(ret());
}

/** Byte-oriented memory helpers implemented by the freestanding runtime. */
function emitMemory(a, enc) {
  const {
    COND, addImm, addReg, andReg, cmpImm, cmpReg, fcvtzs, fmovFromGpr, fmul, ldr, ldrb, ldr32,
    ldpPost, ldur, lslImm, movk, movReg, movz, msub, mul, neg, orrReg, ret, scvtf, stp, stpPre,
    str, str32, subImm, subReg, svc, udiv, strb, stur,
  } = enc;
  // __memcpy(dst, src, n) -> dst
  a.label('__memcpy');
  a.emit(movReg(6, 0));
  a.emit(movReg(5, 0));
  a.emit(movReg(4, 1));
  a.emit(movReg(7, 2));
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

  // __memmove(dst, src, n) -> dst (forward copy; blocks do not overlap)
  a.label('__memmove');
  a.b('__memcpy');

  // __memset(dst, value, n) -> dst
  a.label('__memset');
  a.emit(movReg(6, 0));
  a.emit(movReg(5, 0));
  a.emit(movReg(7, 2));
  a.label('__ms_loop');
  a.emit(cmpImm(7, 0));
  a.bcond(COND.EQ, '__ms_done');
  a.emit(strb(1, 5, 0));
  a.emit(addImm(5, 5, 1));
  a.emit(subImm(7, 7, 1));
  a.b('__ms_loop');
  a.label('__ms_done');
  a.emit(movReg(0, 6));
  a.emit(ret());

  // __memcmp(a, b, n) -> <0, 0, >0
  a.label('__memcmp');
  a.emit(movReg(6, 0));
  a.emit(movReg(7, 1));
  a.emit(movReg(10, 2));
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

/**
 * Emit raw Linux syscall wrappers for the shared AArch64/RISC-V runtime.
 * Every label matches the x86-64 runtime so the C frontend's LIBC_CALLS map
 * needs no per-architecture names. The generic *at calls are used where the
 * legacy syscall does not exist on AArch64.
 * @param {import('../a64/encode.js').Asm} a
 * @param {Record<string, Function>} enc
 */
function emitLinuxSyscalls(a, enc) {
  const { addImm, movReg, movImm, msub, mul, ret, str, subImm, svc, udiv } = enc;
  const call = (number) => {
    a.movImm(8, number);
    a.emit(svc(0));
  };
  const finish = (number) => {
    call(number);
    a.emit(ret());
  };

  // __open(path, flags, mode) -> fd   [openat(AT_FDCWD, path, flags, mode)]
  a.label('__open');
  a.emit(movReg(3, 2));
  a.emit(movReg(2, 1));
  a.emit(movReg(1, 0));
  a.movImm(0, -100);
  finish(56);

  // __read(fd, buf, len) -> bytes
  a.label('__read');
  finish(63);

  // __write(fd, buf, len) -> bytes
  a.label('__write');
  finish(64);

  // __close(fd) -> status
  a.label('__close');
  finish(57);

  // __lseek(fd, offset, whence) -> position
  a.label('__lseek');
  finish(62);

  // __mkdir(path, mode) -> status   [mkdirat(AT_FDCWD, path, mode)]
  a.label('__mkdir');
  a.emit(movReg(2, 1));
  a.emit(movReg(1, 0));
  a.movImm(0, -100);
  finish(34);

  // __unlink(path) -> status   [unlinkat(AT_FDCWD, path, 0)]
  a.label('__unlink');
  a.emit(movReg(2, 0));
  a.emit(movReg(1, 0));
  a.movImm(0, -100);
  a.movImm(2, 0);
  finish(35);

  // __fstat(fd, statbuf) -> status
  a.label('__fstat');
  finish(80);

  // __stat(path, statbuf) -> status   [newfstatat(AT_FDCWD, path, buf, 0)]
  a.label('__stat');
  a.emit(movReg(2, 1));
  a.emit(movReg(1, 0));
  a.movImm(0, -100);
  a.movImm(3, 0);
  finish(79);

  // __lstat(path, statbuf) -> status [newfstatat(AT_FDCWD, path, buf, AT_SYMLINK_NOFOLLOW)]
  a.label('__lstat');
  a.emit(movReg(2, 1));
  a.emit(movReg(1, 0));
  a.movImm(0, -100);
  a.movImm(3, 0x100);
  finish(79);

  // __getdents(fd, buf, len) -> bytes
  a.label('__getdents');
  finish(61);

  // __dup2(oldfd, newfd) -> newfd   [dup3(oldfd, newfd, 0)]
  a.label('__dup2');
  a.movImm(2, 0);
  finish(24);

  // __dup3(oldfd, newfd, flags) -> newfd
  a.label('__dup3');
  finish(24);

  // __fcntl(fd, cmd, arg) -> status
  a.label('__fcntl');
  finish(25);

  // __sethostname(name, len) -> status
  a.label('__sethostname');
  finish(161);

  // __getpid() -> pid
  a.label('__getpid');
  finish(172);

  // __sched_yield() -> status
  a.label('__sched_yield');
  finish(124);

  // __prctl(option, arg2, arg3, arg4, arg5) -> status
  a.label('__prctl');
  finish(167);

  // __rt_sigaction(sig, act, oldact, sigsetsize) -> status
  a.label('__rt_sigaction');
  finish(134);

  // __readlinkat(dirfd, path, buf, len) -> bytes
  a.label('__readlinkat');
  finish(78);

  // __socket(domain, type, protocol) -> fd
  a.label('__socket');
  finish(198);

  // __socketpair(domain, type, protocol, fds) -> status
  a.label('__socketpair');
  finish(199);

  // __bind(fd, addr, len) -> status
  a.label('__bind');
  finish(200);

  // __listen(fd, backlog) -> status
  a.label('__listen');
  finish(201);

  // __accept(fd, addr, addrlen) -> fd
  a.label('__accept');
  finish(202);

  // __getsockname(fd, addr, addrlen) -> status
  a.label('__getsockname');
  finish(204);

  // __getpeername(fd, addr, addrlen) -> status
  a.label('__getpeername');
  finish(205);

  // __sendto(fd, buf, len, flags, addr, addrlen) -> bytes
  a.label('__sendto');
  finish(206);

  // __recvfrom(fd, buf, len, flags, addr, addrlen) -> bytes
  a.label('__recvfrom');
  finish(207);

  // __setsockopt(fd, level, optname, optval, optlen) -> status
  a.label('__setsockopt');
  finish(208);

  // __getsockopt(fd, level, optname, optval, optlen) -> status
  a.label('__getsockopt');
  finish(209);

  // __shutdown(fd, how) -> status
  a.label('__shutdown');
  finish(210);

  // __connect(fd, addr, addrlen) -> status
  a.label('__connect');
  finish(203);

  // __sendmsg(fd, msghdr*, flags) -> bytes
  a.label('__sendmsg');
  finish(211);

  // __recvmsg(fd, msghdr*, flags) -> bytes
  a.label('__recvmsg');
  finish(212);

  // __poll(pollfd*, nfds, timeout_ms) -> ready count
  // ppoll(fds, nfds, timeout*, sigmask=NULL, sigsetsize=8). The source-level
  // timeout is milliseconds, so build the timespec on the stack instead of
  // passing the integer as a pointer.
  a.label('__poll');
  a.emit(subImm(31, 31, 16));
  a.movImm(9, 1000);
  a.emit(udiv(10, 2, 9));             // tv_sec = ms / 1000
  a.emit(msub(11, 10, 9, 2));         // remainder milliseconds
  a.emit(str(10, 31, 0));
  a.movImm(12, 1000000);
  a.emit(mul(11, 11, 12));            // tv_nsec = remainder * 1e6
  a.emit(str(11, 31, 8));
  a.emit(movReg(2, 31));
  a.movImm(3, 0);
  a.movImm(4, 8);
  a.movImm(8, 73);
  a.emit(svc(0));
  a.emit(addImm(31, 31, 16));
  a.emit(ret());

  // __memfd_create(name, flags) -> fd
  a.label('__memfd_create');
  finish(279);

  // __ftruncate(fd, length) -> status
  a.label('__ftruncate');
  finish(46);

  // __mmap6(addr, len, prot, flags, fd, offset) -> pointer
  a.label('__mmap6');
  finish(222);

  // __munmap(addr, len) -> status
  a.label('__munmap');
  finish(215);

  // __clock_gettime(clockid, timespec) -> status
  // On AArch64 syscall 113 is the native 64-bit form; 403 is the y2038 alias
  // used by 32-bit targets. 113 is also implemented by the owned emulator and
  // qemu-user, so keep the shared runtime on the portable number.
  a.label('__clock_gettime');
  finish(113);

  // __nanosleep(req, rem) -> status
  a.label('__nanosleep');
  finish(101);

  // __ioctl(fd, request, arg) -> status
  a.label('__ioctl');
  finish(29);

  // __chdir(path) -> status
  a.label('__chdir');
  finish(49);

  // __mount(source, target, fstype, flags, data) -> status
  a.label('__mount');
  finish(40);

  // __umount2(target, flags) -> status
  a.label('__umount2');
  finish(39);

  // __wait4(pid, status, options, rusage) -> pid
  a.label('__wait4');
  finish(260);

  // __execve(path, argv, envp) -> status (only returns on failure)
  a.label('__execve');
  finish(221);

  // __exit_group(status) -> never returns
  a.label('__exit_group');
  finish(94);
}
