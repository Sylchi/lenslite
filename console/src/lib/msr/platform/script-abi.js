/**
 * Script realm service ABI.
 *
 * Page scripts run as owned ELF images in `lib/emu`. Their WebIDL bindings
 * lower to runtime symbols; those symbols issue one of the syscalls below and
 * the emulator dispatches it to a capability supplied by the caller. The service
 * object is owned code (Window/Document/fetch), never an ambient engine.
 */

/** First syscall number reserved for owned script services. */
export const SCRIPT_SYSCALL_BASE = 0x4d535300;

export const SCRIPT_SERVICE = Object.freeze({
  DOCUMENT_WRITE: 1,
  DOCUMENT_WRITELN: 2,
  WINDOW_OPEN: 3,
});

/** @param {number} service */
export function scriptSyscall(service) {
  return SCRIPT_SYSCALL_BASE + service;
}
