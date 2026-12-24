/**
 * Error types and CLI error reporting shared by every domain module.
 *
 * Each domain keeps its own named classes so a caller can catch one layer's
 * failure without catching another's, but the location formatting, the
 * `field`/`value` suffix and the base `Object.assign` behaviour live here once.
 * A message is always user-facing: nothing in this module falls back to a
 * placeholder or a stub.
 *
 * The classes are grouped by domain in the same order as the library map.
 */

import { debug } from './debug.js';

/** @param {Record<string, any>} where @returns {string} */
function fieldValueSuffix(where) {
  let suffix = '';
  if (where.field !== undefined) suffix += ` (${where.field})`;
  if (where.value !== undefined) suffix += `: ${JSON.stringify(where.value)}`;
  return suffix;
}

// ------------------------------------------------------------------------ CLI

/**
 * Print a command failure in the CLI's common shape. Stacks stay opt-in so
 * normal user errors remain one line.
 *
 * @param {unknown} error
 * @param {string} [prefix] `error` by default; command groups pass `msr aapt`
 *   and similar so every tool uses the same `prefix: message` shape.
 * @param {{write: (text: string) => void}} [stream]
 */
export function reportCommandError(error, prefix = 'error', stream = process.stderr) {
  stream.write(`${prefix}: ${error?.message || String(error)}\n`);
  if (debug('DEBUG_STACK')) stream.write(`${error?.stack || error}\n`);
}

/**
 * Print a command's usage block to stderr. Usage is an error diagnostic when a
 * command is missing; callers that asked for help write it to stdout instead.
 *
 * @param {string} usage
 * @param {{write: (text: string) => void}} [stream]
 */
export function reportUsage(usage, stream = process.stderr) {
  stream.write(usage);
}

// ---------------------------------------------------------------- device tree

/** Base class for every device-tree error. */
export class DtbError extends Error {
  /**
   * @param {string} message
   * @param {Record<string, any>} [where]
   */
  constructor(message, where = {}) {
    super(message);
    this.name = 'DtbError';
    Object.assign(this, where);
  }
}

/** A DTS source could not be tokenized or parsed. */
export class DtsSyntaxError extends DtbError {
  /**
   * @param {string} message
   * @param {{file?: string, line?: number, column?: number, offset?: number}} where
   */
  constructor(message, where = {}) {
    const file = where.file ?? '<input>';
    const line = where.line ?? 0;
    const column = where.column ?? 0;
    super(`${file}:${line}:${column}: ${message}`, { ...where, file, line, column });
    this.name = 'DtsSyntaxError';
  }
}

/** A DTB blob is structurally invalid. */
export class DtbFormatError extends DtbError {
  /**
   * @param {string} message
   * @param {{offset?: number}} [where]
   */
  constructor(message, where = {}) {
    const offset = where.offset;
    const suffix = offset === undefined ? '' : ` (at byte ${offset})`;
    super(`${message}${suffix}`, where);
    this.name = 'DtbFormatError';
  }
}

/** A construct is understood but not implemented by this compiler. */
export class DtbUnsupportedError extends DtbError {
  /**
   * @param {string} message
   * @param {Record<string, any>} [where]
   */
  constructor(message, where = {}) {
    const file = where.file;
    const line = where.line;
    const column = where.column;
    const prefix = file
      ? `${file}:${line ?? 0}:${column ?? 0}: `
      : (where.offset === undefined ? '' : `byte ${where.offset}: `);
    super(`${prefix}${message}`, where);
    this.name = 'DtbUnsupportedError';
  }
}

// ------------------------------------------------------------------- emulator

export class EmulatorError extends Error {
  /**
   * @param {string} message
   * @param {{arch?: string, pc?: bigint|number, bytes?: Uint8Array,
   *          service?: string}} [info]
   */
  constructor(message, info = {}) {
    const where = info.pc === undefined ? '' : ` at pc=0x${BigInt(info.pc).toString(16)}`;
    super(`${message}${where}`);
    this.name = 'EmulatorError';
    this.arch = info.arch || null;
    this.pc = info.pc === undefined ? null : BigInt(info.pc);
    this.bytes = info.bytes ? Uint8Array.from(info.bytes) : null;
    this.service = info.service || null;
  }
}

/** Format a byte string for diagnostics. */
export function hexBytes(bytes) {
  const out = [];
  for (const b of bytes || []) out.push(b.toString(16).padStart(2, '0'));
  return out.join(' ');
}

// ------------------------------------------------------------------ ESP image

export class EspError extends Error {
  /**
   * @param {string} message
   * @param {{offset?: number, line?: number, cause?: unknown}} [info]
   */
  constructor(message, info = {}) {
    super(message);
    this.name = 'EspError';
    this.offset = info.offset;
    this.line = info.line;
    if (info.cause !== undefined) this.cause = info.cause;
  }
}

// -------------------------------------------------------------------- graphics

/** Base class for graphics errors. */
export class GfxError extends Error {
  /**
   * @param {string} message
   * @param {Record<string, any>} [where]
   */
  constructor(message, where = {}) {
    super(message);
    this.name = 'GfxError';
    Object.assign(this, where);
  }
}

/** A point, curve or colour is structurally invalid. */
export class GfxFormatError extends GfxError {
  /**
   * @param {string} message
   * @param {{field?: string, value?: unknown}} [where]
   */
  constructor(message, where = {}) {
    super(`${message}${fieldValueSuffix(where)}`, where);
    this.name = 'GfxFormatError';
  }
}

/** A well-formed value is outside the valid range. */
export class GfxRangeError extends GfxError {
  /**
   * @param {string} message
   * @param {{field?: string, value?: unknown}} [where]
   */
  constructor(message, where = {}) {
    super(`${message}${fieldValueSuffix(where)}`, where);
    this.name = 'GfxRangeError';
  }
}

/** A well-formed request for an operation this layer does not implement. */
export class GfxUnsupportedError extends GfxError {
  /**
   * @param {string} message
   * @param {{field?: string, value?: unknown}} [where]
   */
  constructor(message, where = {}) {
    super(`${message}${fieldValueSuffix(where)}`, where);
    this.name = 'GfxUnsupportedError';
  }
}

// ------------------------------------------------------------------------- MIR

/**
 * Shared MIR code-generation error.
 *
 * Kept here so entry points, verifiers and the IR emitters can import it
 * without pulling in `lib/mir/codegen.js` (which depends on the native runtime
 * buffers).
 */
export class MirCodegenError extends Error {
  /** @param {string} message @param {any} [fn] */
  constructor(message, fn) {
    const where = fn ? ` in ${fn.name} line ${fn.source && fn.source.line}` : '';
    super(`MIR codegen: ${message}${where}`);
    this.name = 'MirCodegenError';
    this.fn = fn || null;
  }
}

// ---------------------------------------------------------------------- motion

/** Base class for motion errors. */
export class MotionError extends Error {
  /**
   * @param {string} message
   * @param {Record<string, any>} [where]
   */
  constructor(message, where = {}) {
    super(message);
    this.name = 'MotionError';
    Object.assign(this, where);
  }
}

/** A timing, spring or gesture argument is structurally invalid. */
export class MotionFormatError extends MotionError {
  /**
   * @param {string} message
   * @param {{field?: string, value?: unknown}} [where]
   */
  constructor(message, where = {}) {
    super(`${message}${fieldValueSuffix(where)}`, where);
    this.name = 'MotionFormatError';
  }
}

/** A well-formed timing or physics value is outside its valid range. */
export class MotionRangeError extends MotionError {
  /**
   * @param {string} message
   * @param {{field?: string, value?: unknown}} [where]
   */
  constructor(message, where = {}) {
    super(`${message}${fieldValueSuffix(where)}`, where);
    this.name = 'MotionRangeError';
  }
}

// ------------------------------------------------------------------------- PHY

/** Base class for every signal-math error. */
export class PhyError extends Error {
  /**
   * @param {string} message
   * @param {Record<string, any>} [where]
   */
  constructor(message, where = {}) {
    super(message);
    this.name = 'PhyError';
    Object.assign(this, where);
  }
}

/** An argument is structurally invalid for the requested computation. */
export class PhyFormatError extends PhyError {
  /**
   * @param {string} message
   * @param {{field?: string, value?: unknown}} [where]
   */
  constructor(message, where = {}) {
    super(`${message}${fieldValueSuffix(where)}`, where);
    this.name = 'PhyFormatError';
  }
}

/** A well-formed value is outside the model's validity range. */
export class PhyRangeError extends PhyError {
  /**
   * @param {string} message
   * @param {{field?: string, value?: unknown}} [where]
   */
  constructor(message, where = {}) {
    super(`${message}${fieldValueSuffix(where)}`, where);
    this.name = 'PhyRangeError';
  }
}

/** The algorithm is understood but not implemented for these parameters. */
export class PhyUnsupportedError extends PhyError {
  /**
   * @param {string} message
   * @param {Record<string, any>} [where]
   */
  constructor(message, where = {}) {
    super(message, where);
    this.name = 'PhyUnsupportedError';
  }
}

// ----------------------------------------------------------------------- radio

/** Base class for every identity/spectrum error. */
export class RadioError extends Error {
  /**
   * @param {string} message
   * @param {Record<string, any>} [where]
   */
  constructor(message, where = {}) {
    super(message);
    this.name = 'RadioError';
    Object.assign(this, where);
  }
}

/** A number, identifier or channel value is structurally invalid. */
export class RadioFormatError extends RadioError {
  /**
   * @param {string} message
   * @param {{field?: string, value?: unknown}} [where]
   */
  constructor(message, where = {}) {
    super(`${message}${fieldValueSuffix(where)}`, where);
    this.name = 'RadioFormatError';
  }
}

/** A value is well formed but outside the requested band or range. */
export class RadioRangeError extends RadioError {
  /**
   * @param {string} message
   * @param {{band?: string|number, value?: unknown}} [where]
   */
  constructor(message, where = {}) {
    let suffix = '';
    if (where.band !== undefined) suffix += ` (band ${where.band})`;
    if (where.value !== undefined) suffix += `: ${JSON.stringify(where.value)}`;
    super(`${message}${suffix}`, where);
    this.name = 'RadioRangeError';
  }
}

/** A band, codec or channel family is understood but not implemented. */
export class RadioUnsupportedError extends RadioError {
  /**
   * @param {string} message
   * @param {Record<string, any>} [where]
   */
  constructor(message, where = {}) {
    super(message, where);
    this.name = 'RadioUnsupportedError';
  }
}

// ----------------------------------------------------------------------- shell

/** Control-flow and error signals used by the shell interpreter. */
export class ShellError extends Error {
  /** @param {string} message @param {number} [status] */
  constructor(message, status = 1) {
    super(message);
    this.name = 'ShellError';
    this.status = status;
  }
}

export class ShellExit extends Error {
  /** @param {number} status */
  constructor(status = 0) {
    super(`exit ${status}`);
    this.name = 'ShellExit';
    this.status = status;
  }
}

export class ShellReturn extends Error {
  /** @param {number} status */
  constructor(status = 0) {
    super('return');
    this.name = 'ShellReturn';
    this.status = status;
  }
}

export class ShellBreak extends Error {
  /** @param {number} levels */
  constructor(levels = 1) {
    super('break');
    this.name = 'ShellBreak';
    this.levels = levels;
  }
}

export class ShellContinue extends Error {
  /** @param {number} levels */
  constructor(levels = 1) {
    super('continue');
    this.name = 'ShellContinue';
    this.levels = levels;
  }
}

// ------------------------------------------------------------------------- SVG

/**
 * @param {string} message
 * @param {{offset?:number, line?:number, column?:number}} where
 */
function formatSvgMessage(message, where) {
  if (where.line !== undefined && where.column !== undefined) {
    return `${message} at line ${where.line}, column ${where.column}`;
  }
  if (where.offset !== undefined) return `${message} at byte ${where.offset}`;
  return message;
}

export class SvgError extends Error {
  /**
   * @param {string} message
   * @param {{offset?:number, line?:number, column?:number, element?:any}} [where]
   */
  constructor(message, where = {}) {
    super(formatSvgMessage(message, where));
    this.name = 'SvgError';
    this.offset = where.offset;
    this.line = where.line;
    this.column = where.column;
    this.element = where.element;
  }
}

/**
 * Throw a location-aware rendering error for an element.
 * @param {string} message
 * @param {any} element
 * @returns {never}
 */
export function failAtElement(message, element) {
  const where = element
    ? { offset: element.offset, line: element.line, column: element.column, element }
    : {};
  throw new SvgError(message, where);
}

/**
 * Attach element location to an error unless it already has one.
 * @param {any} error
 * @param {any} element
 * @returns {SvgError}
 */
export function atElement(error, element) {
  if (error instanceof SvgError && error.line !== undefined) return error;
  return new SvgError(error.message, element
    ? { offset: element.offset, line: element.line, column: element.column, element }
    : {});
}

// ------------------------------------------------------------------------ wire

/** Base class for every wire-protocol error. */
export class WireError extends Error {
  /**
   * @param {string} message
   * @param {Record<string, any>} [where]
   */
  constructor(message, where = {}) {
    super(message);
    this.name = 'WireError';
    Object.assign(this, where);
  }
}

/** A frame, packet or register value is structurally invalid. */
export class WireFormatError extends WireError {
  /**
   * @param {string} message
   * @param {{offset?: number, field?: string}} [where]
   */
  constructor(message, where = {}) {
    const suffix = where.offset === undefined ? '' : ` (at byte ${where.offset})`;
    super(`${message}${suffix}`, where);
    this.name = 'WireFormatError';
  }
}

/** A transfer violated the protocol's state machine (NACK, wrong phase, ...). */
export class WireProtocolError extends WireError {
  /**
   * @param {string} message
   * @param {Record<string, any>} [where]
   */
  constructor(message, where = {}) {
    super(message, where);
    this.name = 'WireProtocolError';
  }
}

/** A construct is understood but not implemented by this codec. */
export class WireUnsupportedError extends WireError {
  /**
   * @param {string} message
   * @param {Record<string, any>} [where]
   */
  constructor(message, where = {}) {
    super(message, where);
    this.name = 'WireUnsupportedError';
  }
}
