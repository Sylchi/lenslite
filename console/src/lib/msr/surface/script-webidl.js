/**
 * WebIDL for the globals owned by the script realm.
 *
 * These interfaces are layered over the built-in table by the owned evaluator,
 * so a page script sees `document` and `window` as ordinary globals. Every
 * operation is backed by our runtime symbol, which the emulator dispatches to
 * the injected Window/Document capability. Nothing here depends on QuickJS,
 * Node or a browser engine.
 */

export const SCRIPT_WEBIDL = Object.freeze({
  path: '<msr-script-webidl>',
  text: `
[Path=document, Target=linux]
interface ScriptDocument {
  [Symbol=__script_document_write] void write(DOMString text);
  [Symbol=__script_document_writeln] void writeln(DOMString text);
};

[Path=window, Target=linux]
interface ScriptWindow {
  [Symbol=__script_window_open] void open(DOMString url);
};
`,
});
