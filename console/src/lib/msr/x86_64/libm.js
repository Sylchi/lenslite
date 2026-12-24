/**
 * Freestanding libm for the x86_64 runtime.
 *
 * Doubles travel as raw IEEE-754 words in the source register vocabulary
 * (x0/x1 for arguments, x0 for the result), exactly like every other runtime
 * routine. Integer-only routines (fabs, copysign, isnan, frexp, ldexp) stay in
 * GPRs; rounding uses SSE4.1 ROUNDSD; the transcendental functions use the x87
 * unit, which implements log2/2^x/trig in hardware.
 *
 * Every routine that reads an argument back from memory first spills it to its
 * own frame: `[rsp]` holds the return address at entry, not argument zero.
 *
 * This module is target-specific by design: the AArch64/RISC-V backends have
 * their own instruction vocabulary and do not share x87 lowering.
 */

import {
  COND, addImm, andReg, cmpImm, cmpReg, fadd, faddp, fcmp, fcvtzs, fcos, fdiv,
  fld1, fldD, fldl2e, fldlg2, fldln2, fmovFromGpr, fmovToGpr, fmul, fmulp,
  fnstswAx, fpatan, fprem, fptan, fscale, fsin, fstp0, fstp1, fstpD, fsub,
  fsubp, fsubX87, f2xm1, fyl2x, frndint, fxch, ldr, movReg, orrReg, ret,
  roundsd, scvtf, shrImm, sqrtsd, str, str32, subImm,
} from './encode.js';

/** 0x7fffffffffffffff: clears the sign bit. */
const ABS_MASK = 0x7fffffffffffffffn;
/** 0x8000000000000000: the sign bit. */
const SIGN_MASK = 0x8000000000000000n;
/** Exponent mask (without the sign bit). */
const EXP_MASK = 0x7ff0000000000000n;
/** Mantissa + sign mask used by frexp. */
const FREXP_MANT = 0x800fffffffffffffn;
/** 0.5 in IEEE-754 bits (frexp's normalised mantissa exponent). */
const HALF_BITS = 0x3fe0000000000000n;
/** 2^54, used to normalise subnormals in frexp. */
const TWO54_BITS = 0x4350000000000000n;
/** 1.0, 2.0 and 1/3. */
const ONE_BITS = 0x3ff0000000000000n;
const TWO_BITS = 0x4000000000000000n;
const THIRD_BITS = 0x3fd5555555555555n;

/**
 * Emit the libm routines.
 * @param {import('./encode.js').Asm} a
 */
export function emitLibm(a) {
  /**
   * Run `body` with a 16-byte frame that has argument zero at [rsp+0] and
   * argument one (when `twoArgs`) at [rsp+8]. The result is loaded from
   * [rsp+0] unless `keepResult` is false.
   * @param {() => void} body
   * @param {{twoArgs?: boolean, keepResult?: boolean}} [opts]
   */
  const framed = (body, opts = {}) => {
    a.emit(subImm(31, 31, 16));
    a.emit(str(0, 31, 0));
    if (opts.twoArgs) a.emit(str(1, 31, 8));
    body();
    if (opts.keepResult !== false) a.emit(ldr(0, 31, 0));
    a.emit(addImm(31, 31, 16));
    a.emit(ret());
  };

  /* ---------------------------------------------------------- bit ops -- */

  // __fabs(x): x & ~sign
  a.label('__fabs');
  a.movImm(1, ABS_MASK);
  a.emit(andReg(0, 0, 1));
  a.emit(ret());

  // __copysign(x, y): (x & ~sign) | (y & sign)
  a.label('__copysign');
  a.movImm(2, ABS_MASK);
  a.emit(andReg(0, 0, 2));
  a.movImm(2, SIGN_MASK);
  a.emit(andReg(1, 1, 2));
  a.emit(orrReg(0, 0, 1));
  a.emit(ret());

  // __signbit(x): (bits >> 63) & 1
  a.label('__signbit');
  a.emit(shrImm(0, 63));
  a.emit(ret());

  // __isnan(x): abs > +inf (NaN has a non-zero mantissa)
  a.label('__isnan');
  a.movImm(1, ABS_MASK);
  a.emit(andReg(0, 0, 1));
  a.movImm(1, EXP_MASK);
  a.emit(cmpReg(0, 1));
  a.movImm(0, 0);
  a.bcond(COND.LS, '__isnan_done');
  a.movImm(0, 1);
  a.label('__isnan_done');
  a.emit(ret());

  // __isinf(x): abs == +inf
  a.label('__isinf');
  a.movImm(1, ABS_MASK);
  a.emit(andReg(0, 0, 1));
  a.movImm(1, EXP_MASK);
  a.emit(cmpReg(0, 1));
  a.movImm(0, 0);
  a.bcond(COND.NE, '__isinf_done');
  a.movImm(0, 1);
  a.label('__isinf_done');
  a.emit(ret());

  // __isfinite(x): abs < +inf
  a.label('__isfinite');
  a.movImm(1, ABS_MASK);
  a.emit(andReg(0, 0, 1));
  a.movImm(1, EXP_MASK);
  a.emit(cmpReg(0, 1));
  a.movImm(0, 0);
  a.bcond(COND.CS, '__isfinite_done');
  a.movImm(0, 1);
  a.label('__isfinite_done');
  a.emit(ret());

  /* --------------------------------------------------------- rounding -- */

  const unaryRound = (label, mode) => {
    a.label(label);
    a.emit(fmovFromGpr(0, 0));
    a.emit(roundsd(0, 0, mode));
    a.emit(fmovToGpr(0, 0));
    a.emit(ret());
  };
  unaryRound('__floor', 1);
  unaryRound('__ceil', 2);
  unaryRound('__trunc', 3);
  unaryRound('__rint', 0);
  unaryRound('__nearbyint', 0);

  // __round(x): trunc(x + copysign(0.5, x)) — C round, half away from zero.
  a.label('__round');
  a.movImm(2, SIGN_MASK);
  a.emit(andReg(2, 0, 2));
  a.movImm(1, HALF_BITS);
  a.emit(orrReg(2, 2, 1));
  a.emit(fmovFromGpr(0, 0));
  a.emit(fmovFromGpr(1, 2));
  a.emit(fadd(0, 0, 1));
  a.emit(roundsd(0, 0, 3));
  a.emit(fmovToGpr(0, 0));
  a.emit(ret());

  // __lrint / __llrint: round to nearest-even, then convert to int64.
  for (const label of ['__lrint', '__llrint']) {
    a.label(label);
    a.emit(fmovFromGpr(0, 0));
    a.emit(roundsd(0, 0, 0));
    a.emit(fcvtzs(0, 0));
    a.emit(ret());
  }
  // __lround / __llround: half away from zero, then convert.
  for (const label of ['__lround', '__llround']) {
    a.label(label);
    a.movImm(2, SIGN_MASK);
    a.emit(andReg(2, 0, 2));
    a.movImm(1, HALF_BITS);
    a.emit(orrReg(2, 2, 1));
    a.emit(fmovFromGpr(0, 0));
    a.emit(fmovFromGpr(1, 2));
    a.emit(fadd(0, 0, 1));
    a.emit(roundsd(0, 0, 3));
    a.emit(fcvtzs(0, 0));
    a.emit(ret());
  }

  /* ------------------------------------------------------------ sqrt -- */

  a.label('__sqrt');
  a.emit(fmovFromGpr(0, 0));
  a.emit(sqrtsd(0, 0));
  a.emit(fmovToGpr(0, 0));
  a.emit(ret());

  /* ------------------------------------------------------------ frexp -- */

  a.label('__frexp');
  framed(() => {
    // abs == 0 or abs >= inf: return x, *e = 0.
    a.movImm(2, ABS_MASK);
    a.emit(andReg(2, 0, 2));
    a.emit(cmpImm(2, 0));
    a.bcond(COND.EQ, '__frexp_zero');
    a.movImm(3, EXP_MASK);
    a.emit(cmpReg(2, 3));
    a.bcond(COND.CS, '__frexp_special');
    // exp = (bits >> 52) & 0x7ff
    a.emit(movReg(4, 0));
    a.emit(shrImm(4, 52));
    a.movImm(5, 0x7ff);
    a.emit(andReg(4, 4, 5));
    a.emit(cmpImm(4, 0));
    a.bcond(COND.NE, '__frexp_normal');
    // Subnormal: scale by 2^54, then subtract 54 from the exponent.
    a.movImm(5, TWO54_BITS);
    a.emit(str(5, 31, 8));
    a.emit(fldD(31, 0));
    a.emit(fldD(31, 8));
    a.emit(fmulp());
    a.emit(fstpD(31, 0));
    a.emit(ldr(0, 31, 0));
    a.emit(movReg(4, 0));
    a.emit(shrImm(4, 52));
    a.movImm(5, 0x7ff);
    a.emit(andReg(4, 4, 5));
    a.emit(subImm(4, 4, 54));
    a.label('__frexp_normal');
    a.emit(subImm(4, 4, 1022));
    a.emit(str32(4, 1, 0));
    a.movImm(5, FREXP_MANT);
    a.emit(andReg(0, 0, 5));
    a.movImm(5, HALF_BITS);
    a.emit(orrReg(0, 0, 5));
    a.b('__frexp_done');
    a.label('__frexp_zero');
    a.movImm(4, 0);
    a.emit(str32(4, 1, 0));
    a.b('__frexp_done');
    a.label('__frexp_special');
    a.movImm(4, 0);
    a.emit(str32(4, 1, 0));
    a.label('__frexp_done');
  }, { keepResult: false });

  /* ------------------------------------------------- ldexp / scalbn -- */

  // __ldexp(x, n): x * 2^n. FSCALE performs the scaling in the x87 unit,
  // including overflow to infinity and gradual underflow to zero.
  a.label('__ldexp');
  framed(() => {
    a.emit(scvtf(0, 1));          // xmm0 = (double)n
    a.emit(fmovToGpr(2, 0));
    a.emit(str(2, 31, 8));
    a.emit(fldD(31, 0));          // st0 = x
    a.emit(fldD(31, 8));          // st0 = n, st1 = x
    a.emit(fxch());               // st0 = x, st1 = n
    a.emit(fscale());             // st0 = x * 2^n
    a.emit(fxch());               // st0 = n, st1 = result
    a.emit(fstp0());              // st0 = result
    a.emit(fstpD(31, 0));
  });
  a.label('__scalbn');
  a.b('__ldexp');
  a.label('__scalbln');
  a.b('__ldexp');

  /* ------------------------------------------------------------ fmod -- */

  // __fmod(x, y): exact x87 remainder loop (FPREM reduces one quotient bit
  // group at a time; C2 signals that another pass is needed).
  a.label('__fmod');
  framed(() => {
    a.emit(fldD(31, 8));          // st0 = y
    a.emit(fldD(31, 0));          // st0 = x, st1 = y
    a.label('__fmod_loop');
    a.emit(fprem());
    a.emit(fnstswAx());
    a.movImm(1, 0x400);
    a.emit(andReg(0, 0, 1));
    a.cbnz(0, '__fmod_loop');
    a.emit(fxch());               // st0 = y, st1 = remainder
    a.emit(fstp0());              // st0 = remainder
    a.emit(fstpD(31, 0));
  }, { twoArgs: true });
  a.label('__remainder');
  a.b('__fmod');

  /* ------------------------------------------------ x87 transcendental -- */

  // exp2(z): split z into an integer n and a fraction f, evaluate 2^f with
  // F2XM1 and scale by 2^n. Consumes the two stack copies of z (st0, st1) and
  // leaves the result in st0.
  const exp2 = () => {
    a.emit(frndint());       // st0 = n, st1 = z
    a.emit(fxch());          // st0 = z, st1 = n
    a.emit(fsubX87());       // st0 = z - n
    a.emit(f2xm1());         // st0 = 2^(z-n) - 1
    a.emit(fld1());          // st0 = 1, st1 = 2^f - 1
    a.emit(faddp());         // st0 = 2^f
    a.emit(fscale());        // st0 = 2^f * 2^n
    a.emit(fxch());          // st0 = n, st1 = result
    a.emit(fstp0());         // st0 = result
  };

  // __exp2(x)
  a.label('__exp2');
  framed(() => {
    a.emit(fldD(31, 0));
    a.emit(fldD(31, 0));
    exp2();
    a.emit(fstpD(31, 0));
  });

  // __exp(x) = 2^(x * log2(e))
  a.label('__exp');
  framed(() => {
    a.emit(fldD(31, 0));
    a.emit(fldl2e());
    a.emit(fmulp());              // st0 = z = x * log2(e)
    a.emit(fstpD(31, 8));         // z -> [sp+8]
    a.emit(fldD(31, 8));
    a.emit(fldD(31, 8));          // two copies of z
    exp2();
    a.emit(fstpD(31, 0));
  });

  // __expm1(x) = exp(x) - 1
  a.label('__expm1');
  framed(() => {
    a.emit(fldD(31, 0));
    a.emit(fldl2e());
    a.emit(fmulp());
    a.emit(fstpD(31, 8));
    a.emit(fldD(31, 8));
    a.emit(fldD(31, 8));
    exp2();
    a.emit(fld1());
    a.emit(fsubp());
    a.emit(fstpD(31, 0));
  });

  // __log(x) = ln(2) * log2(x)
  a.label('__log');
  framed(() => {
    a.emit(fldln2());
    a.emit(fldD(31, 0));
    a.emit(fyl2x());
    a.emit(fstpD(31, 0));
  });

  // __log2(x)
  a.label('__log2');
  framed(() => {
    a.emit(fld1());
    a.emit(fldD(31, 0));
    a.emit(fyl2x());
    a.emit(fstpD(31, 0));
  });

  // __log10(x)
  a.label('__log10');
  framed(() => {
    a.emit(fldlg2());
    a.emit(fldD(31, 0));
    a.emit(fyl2x());
    a.emit(fstpD(31, 0));
  });

  // __log1p(x) = ln(1 + x)
  a.label('__log1p');
  framed(() => {
    a.emit(fldln2());
    a.emit(fld1());
    a.emit(fldD(31, 0));
    a.emit(faddp());
    a.emit(fyl2x());
    a.emit(fstpD(31, 0));
  });

  // __sin / __cos / __tan
  a.label('__sin');
  framed(() => {
    a.emit(fldD(31, 0));
    a.emit(fsin());
    a.emit(fstpD(31, 0));
  });

  a.label('__cos');
  framed(() => {
    a.emit(fldD(31, 0));
    a.emit(fcos());
    a.emit(fstpD(31, 0));
  });

  a.label('__tan');
  framed(() => {
    a.emit(fldD(31, 0));
    a.emit(fptan());              // st0 = 1, st1 = tan
    a.emit(fstp0());              // discard the 1, leaving tan
    a.emit(fstpD(31, 0));
  });

  // __atan(x): atan2(x, 1)
  a.label('__atan');
  framed(() => {
    a.emit(fldD(31, 0));
    a.emit(fld1());
    a.emit(fpatan());
    a.emit(fstpD(31, 0));
  });

  // __atan2(y, x): FPATAN divides ST(1) by ST(0), so push y first, then x.
  a.label('__atan2');
  framed(() => {
    a.emit(fldD(31, 0));          // st0 = y
    a.emit(fldD(31, 8));          // st0 = x, st1 = y
    a.emit(fpatan());
    a.emit(fstpD(31, 0));
  }, { twoArgs: true });

  /* -------------------------------------------------------------- pow -- */

  // exp2 for a value already in ST(0): duplicate it, then run the split.
  const exp2FromStack = () => {
    a.emit(fstpD(31, 16));
    a.emit(fldD(31, 16));
    a.emit(fldD(31, 16));
    exp2();
  };

  a.label('__pow');
  a.emit(subImm(31, 31, 32));
  a.emit(str(0, 31, 0));    // x
  a.emit(str(1, 31, 8));    // y
  // y == 0 -> 1.0
  a.movImm(2, ABS_MASK);
  a.emit(andReg(2, 1, 2));
  a.emit(cmpImm(2, 0));
  a.bcond(COND.NE, '__pow_not_zero_y');
  a.movImm(0, ONE_BITS);
  a.b('__pow_done');
  a.label('__pow_not_zero_y');
  // y is NaN -> NaN
  a.movImm(2, ABS_MASK);
  a.emit(andReg(2, 1, 2));
  a.movImm(3, EXP_MASK);
  a.emit(cmpReg(2, 3));
  a.bcond(COND.LS, '__pow_y_finite');
  a.emit(movReg(0, 1));
  a.b('__pow_done');
  a.label('__pow_y_finite');
  // x == 0 -> (y > 0 ? 0 : inf).
  a.movImm(2, ABS_MASK);
  a.emit(andReg(2, 0, 2));
  a.emit(cmpImm(2, 0));
  a.bcond(COND.NE, '__pow_x_nonzero');
  a.movImm(2, SIGN_MASK);
  a.emit(andReg(2, 1, 2));
  a.emit(cmpImm(2, 0));
  a.bcond(COND.NE, '__pow_zero_neg');
  a.movImm(0, 0);           // +0
  a.b('__pow_done');
  a.label('__pow_zero_neg');
  a.movImm(0, 0x7ff0000000000000n);  // +inf
  a.b('__pow_done');
  a.label('__pow_x_nonzero');
  // Negative base: require an integer y, compute |x|^y, then fix the sign.
  a.movImm(2, SIGN_MASK);
  a.emit(andReg(2, 0, 2));
  a.emit(cmpImm(2, 0));
  a.bcond(COND.EQ, '__pow_general');
  // y == trunc(y) ?
  a.emit(fmovFromGpr(0, 1));
  a.emit(roundsd(1, 0, 3));
  a.emit(fmovToGpr(2, 1));
  a.emit(cmpReg(1, 2));
  a.bcond(COND.NE, '__pow_nan');
  // x = |x|
  a.movImm(2, ABS_MASK);
  a.emit(andReg(0, 0, 2));
  a.emit(fldD(31, 8));
  a.emit(fldD(31, 0));
  a.emit(fyl2x());
  exp2FromStack();
  a.emit(fstpD(31, 16));
  // odd y -> flip the result's sign. y is integral, so bit 0 decides parity;
  // doubles >= 2^53 are even.
  a.emit(fmovFromGpr(0, 1));
  a.emit(fcvtzs(2, 0));
  a.movImm(3, 1);
  a.emit(andReg(2, 2, 3));
  a.emit(ldr(0, 31, 16));
  a.emit(cmpImm(2, 0));
  a.bcond(COND.EQ, '__pow_done');
  a.movImm(3, SIGN_MASK);
  a.emit(andReg(3, 0, 3));
  a.movImm(2, ABS_MASK);
  a.emit(andReg(0, 0, 2));
  a.emit(orrReg(0, 0, 3));
  a.b('__pow_done');
  a.label('__pow_nan');
  a.movImm(0, 0x7ff8000000000000n);
  a.b('__pow_done');
  a.label('__pow_general');
  a.emit(fldD(31, 8));
  a.emit(fldD(31, 0));
  a.emit(fyl2x());
  exp2FromStack();
  a.emit(fstpD(31, 16));
  a.emit(ldr(0, 31, 16));
  a.label('__pow_done');
  a.emit(addImm(31, 31, 32));
  a.emit(ret());

  /* ---------------------------------------------------- inverse trig -- */

  // __asin(x) = atan2(x, sqrt(1 - x*x))
  a.label('__asin');
  framed(() => {
    a.emit(fmovFromGpr(0, 0));
    a.emit(fmul(0, 0, 0));
    a.movImm(1, ONE_BITS);
    a.emit(fmovFromGpr(1, 1));
    a.emit(fsub(0, 1, 0));    // 1 - x*x
    a.emit(sqrtsd(0, 0));
    a.emit(fmovToGpr(1, 0));  // y = sqrt(1-x*x)
    a.emit(ldr(0, 31, 0));    // x
    a.bl('__atan2');
  });

  // __acos(x) = atan2(sqrt(1 - x*x), x)
  a.label('__acos');
  framed(() => {
    a.emit(fmovFromGpr(0, 0));
    a.emit(fmul(0, 0, 0));
    a.movImm(1, ONE_BITS);
    a.emit(fmovFromGpr(1, 1));
    a.emit(fsub(0, 1, 0));
    a.emit(sqrtsd(0, 0));
    a.emit(fmovToGpr(0, 0));  // y = sqrt(1-x*x)
    a.emit(ldr(1, 31, 0));    // x
    a.bl('__atan2');
  });

  /* ------------------------------------------------------- hyperbolics -- */

  // __sinh(x) = (exp(x) - exp(-x)) / 2
  a.label('__sinh');
  framed(() => {
    a.bl('__exp');
    a.emit(str(0, 31, 8));
    a.emit(ldr(0, 31, 0));
    a.movImm(1, SIGN_MASK);
    a.emit(andReg(0, 0, 1));
    a.bl('__exp');
    a.emit(fmovFromGpr(0, 0));       // exp(-x)
    a.emit(ldr(1, 31, 8));
    a.emit(fmovFromGpr(1, 1));       // exp(x)
    a.emit(fsub(0, 1, 0));           // exp(x) - exp(-x)
    a.movImm(1, TWO_BITS);
    a.emit(fmovFromGpr(1, 1));
    a.emit(fdiv(0, 0, 1));
    a.emit(fmovToGpr(0, 0));
  });

  // __cosh(x) = (exp(x) + exp(-x)) / 2
  a.label('__cosh');
  framed(() => {
    a.bl('__exp');
    a.emit(str(0, 31, 8));
    a.emit(ldr(0, 31, 0));
    a.movImm(1, SIGN_MASK);
    a.emit(andReg(0, 0, 1));
    a.bl('__exp');
    a.emit(fmovFromGpr(0, 0));
    a.emit(ldr(1, 31, 8));
    a.emit(fmovFromGpr(1, 1));
    a.emit(fadd(0, 0, 1));
    a.movImm(1, TWO_BITS);
    a.emit(fmovFromGpr(1, 1));
    a.emit(fdiv(0, 0, 1));
    a.emit(fmovToGpr(0, 0));
  });

  // __tanh(x) = (exp(2x) - 1) / (exp(2x) + 1)
  a.label('__tanh');
  framed(() => {
    a.movImm(1, TWO_BITS);
    a.emit(fmovFromGpr(0, 0));
    a.emit(fmovFromGpr(1, 1));
    a.emit(fmul(0, 0, 1));
    a.emit(fmovToGpr(0, 0));
    a.bl('__exp');
    a.emit(fmovFromGpr(0, 0));         // e
    a.movImm(1, ONE_BITS);
    a.emit(fmovFromGpr(1, 1));
    a.emit(fsub(2, 0, 1));             // e - 1
    a.emit(fadd(0, 0, 1));             // e + 1
    a.emit(fdiv(0, 2, 0));
    a.emit(fmovToGpr(0, 0));
  });

  // __asinh(x) = log(x + sqrt(x*x + 1))
  a.label('__asinh');
  framed(() => {
    a.emit(fmovFromGpr(0, 0));
    a.emit(fmul(0, 0, 0));
    a.movImm(1, ONE_BITS);
    a.emit(fmovFromGpr(1, 1));
    a.emit(fadd(0, 0, 1));
    a.emit(sqrtsd(0, 0));
    a.emit(fmovToGpr(1, 0));
    a.emit(ldr(0, 31, 0));
    a.emit(fmovFromGpr(0, 0));
    a.emit(fmovFromGpr(1, 1));
    a.emit(fadd(0, 0, 1));
    a.emit(fmovToGpr(0, 0));
    a.bl('__log');
  });

  // __acosh(x) = log(x + sqrt(x*x - 1))
  a.label('__acosh');
  framed(() => {
    a.emit(fmovFromGpr(0, 0));
    a.emit(fmul(0, 0, 0));
    a.movImm(1, ONE_BITS);
    a.emit(fmovFromGpr(1, 1));
    a.emit(fsub(0, 0, 1));
    a.emit(sqrtsd(0, 0));
    a.emit(fmovToGpr(1, 0));
    a.emit(ldr(0, 31, 0));
    a.emit(fmovFromGpr(0, 0));
    a.emit(fmovFromGpr(1, 1));
    a.emit(fadd(0, 0, 1));
    a.emit(fmovToGpr(0, 0));
    a.bl('__log');
  });

  // __atanh(x) = 0.5 * log((1 + x) / (1 - x))
  a.label('__atanh');
  framed(() => {
    a.movImm(1, ONE_BITS);
    a.emit(fmovFromGpr(0, 0));
    a.emit(fmovFromGpr(1, 1));
    a.emit(fadd(2, 1, 0));             // 1 + x
    a.emit(fsub(0, 1, 0));             // 1 - x
    a.emit(fdiv(0, 2, 0));
    a.emit(fmovToGpr(0, 0));
    a.bl('__log');
    a.emit(fmovFromGpr(0, 0));
    a.movImm(1, HALF_BITS);            // 0.5
    a.emit(fmovFromGpr(1, 1));
    a.emit(fmul(0, 0, 1));
    a.emit(fmovToGpr(0, 0));
  });

  /* ---------------------------------------------------- misc doubles -- */

  // __hypot(x, y) = sqrt(x*x + y*y)
  a.label('__hypot');
  a.emit(fmovFromGpr(0, 0));
  a.emit(fmovFromGpr(1, 1));
  a.emit(fmul(0, 0, 0));
  a.emit(fmul(1, 1, 1));
  a.emit(fadd(0, 0, 1));
  a.emit(sqrtsd(0, 0));
  a.emit(fmovToGpr(0, 0));
  a.emit(ret());

  // __cbrt(x) = sign(x) * |x|^(1/3)
  a.label('__cbrt');
  framed(() => {
    a.movImm(2, SIGN_MASK);
    a.emit(andReg(2, 0, 2));
    a.emit(str(2, 31, 8));
    a.movImm(2, ABS_MASK);
    a.emit(andReg(0, 0, 2));
    a.movImm(1, THIRD_BITS);  // 1/3
    a.bl('__pow');
    a.emit(ldr(2, 31, 8));
    a.emit(cmpImm(2, 0));
    a.bcond(COND.EQ, '__cbrt_done');
    a.movImm(2, SIGN_MASK);
    a.emit(andReg(2, 0, 2));
    a.movImm(3, ABS_MASK);
    a.emit(andReg(0, 0, 3));
    a.emit(orrReg(0, 0, 2));
    a.label('__cbrt_done');
  });

  // __fmin(x, y) / __fmax(x, y): NaN wins only when the other operand is NaN.
  const minmax = (label, takeSmaller) => {
    const yLabel = `${label}_y`;
    const doneLabel = `${label}_done`;
    a.label(label);
    a.movImm(2, ABS_MASK);
    a.emit(andReg(2, 0, 2));
    a.movImm(3, EXP_MASK);
    a.emit(cmpReg(2, 3));
    a.bcond(COND.HI, yLabel);
    a.movImm(2, ABS_MASK);
    a.emit(andReg(2, 1, 2));
    a.emit(cmpReg(2, 3));
    a.bcond(COND.HI, doneLabel);
    a.emit(fmovFromGpr(0, 0));
    a.emit(fmovFromGpr(1, 1));
    a.emit(fcmp(0, 1));
    a.bcond(takeSmaller ? COND.LT : COND.GT, doneLabel);
    a.emit(movReg(0, 1));
    a.b(doneLabel);
    a.label(yLabel);
    a.emit(movReg(0, 1));
    a.label(doneLabel);
    a.emit(ret());
  };
  minmax('__fmin', true);
  minmax('__fmax', false);

  // __modf(x, iptr): *iptr = trunc(x); return x - trunc(x)
  a.label('__modf');
  framed(() => {
    a.emit(fmovFromGpr(0, 0));
    a.emit(roundsd(1, 0, 3));
    a.emit(fmovToGpr(2, 1));
    a.emit(str(2, 1, 0));
    a.emit(fsub(0, 0, 1));
    a.emit(fmovToGpr(0, 0));
  }, { keepResult: false });
}
