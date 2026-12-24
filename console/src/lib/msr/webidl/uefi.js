/**
 * Built-in WebIDL schema: the runtime ABI visible to JavaScript.
 *
 * WebIDL plays the role a syscall table or a platform header plays for C: an
 * operation is a runtime call and an attribute is a runtime-owned property. The
 * `[Path]` extended attribute decides the JavaScript spelling, `[Symbol]` names
 * the runtime routine the MIR links, and `[Builtin]` selects the shared print
 * family so formatting stays in one place.
 *
 * The three browser-like surfaces map onto three different runtime mechanisms:
 *   - `console` is the print layer. On UEFI its byte sink is
 *     EFI_SERIAL_IO_PROTOCOL (`__uart_write`), falling back to ConOut; on a
 *     native target it is write(2) on stdout.
 *   - `window` is the Graphics Output Protocol framebuffer
 *     (`__gop_clear`, `__gop_pixel`, `__gop_fill_rect`, width/height).
 *   - `document` is plain memory: an 8 KiB text buffer managed by
 *     `__doc_*`. It never touches a display protocol; rendering is an explicit
 *     `window` call.
 *
 * The UEFI-only interfaces are tagged `[Target=uefi]`, so the same JavaScript
 * source builds for a native ELF target without exposing firmware calls that
 * do not exist there.
 */

import { compileWebIdl, mergeBindings } from './bind.js';

export const BUILTIN_WEBIDL = `
// ---------------------------------------------------------------- console

[Path=console]
interface Console {
  [Builtin=println, Variadic] void log(any... values);
  [Builtin=println, Variadic] void info(any... values);
  [Builtin=println, Variadic] void warn(any... values);
  [Builtin=println, Variadic] void error(any... values);
  [Builtin=println, Variadic] void debug(any... values);
};

// ---------------------------------------------------------------- window

[Path=window, Target=uefi]
interface Window {
  [GetSymbol=__gop_width] readonly attribute unsigned long width;
  [GetSymbol=__gop_height] readonly attribute unsigned long height;
  [Symbol=__gop_clear] void clear(unsigned long color);
  [Symbol=__gop_pixel] void setPixel(long x, long y, unsigned long color);
  [Symbol=__gop_fill_rect] void fillRect(long x, long y, long w, long h,
                                         unsigned long color);
};

// ------------------------------------------------------------------- DOM

[Path=document]
interface Document {
  // The document is an in-memory text buffer, not an output stream.
  [Symbol=__doc_write] void write(DOMString text);
  [Symbol=__doc_writeln] void writeln(DOMString text);
  [Symbol=__doc_clear] void clear();
  // Text nodes are values, not objects: the identity keeps appendChild
  // callable on a plain string.
  [ReturnFirst] DOMString createTextNode(DOMString text);
  [Symbol=__doc_set_text, GetSymbol=__doc_text] attribute DOMString textContent;
  // Runtime-owned element object. Its operations are bound below.
  readonly attribute Element body;
};

[Path=document.body]
interface Element {
  [Symbol=__doc_append] void appendChild(DOMString child);
  [Symbol=__doc_append] void append(DOMString child);
  [Symbol=__doc_clear] void replaceChildren();
  [Symbol=__doc_set_text, GetSymbol=__doc_text] attribute DOMString textContent;
  [Symbol=__doc_set_text, GetSymbol=__doc_text] attribute DOMString innerText;
};

// ---------------------------------------------------------------- UEFI

[Path=uefi, Target=uefi]
interface Uefi {
  // Boot Services -> AllocatePool(EfiLoaderData, size, &block)
  [Symbol=__uefi_alloc] object allocatePool(unsigned long bytes);
  // Boot Services -> FreePool(block)
  [Symbol=__uefi_free] void freePool(object block);
  // Boot Services -> Exit(ImageHandle, status, 0, NULL)
  [Symbol=exit, NoReturn] void exit(unsigned long status);
  // Raw UART access through the same serial sink as console.
  readonly attribute TextOutput console;
};

[Path=uefi.console, Target=uefi]
interface TextOutput {
  [Symbol=__print_str] void write(DOMString text);
  [Symbol=__println_str] void writeln(DOMString text);
};
`;

let cached = null;

/**
 * The built-in binding table for one target OS.
 * @param {{os?: string}} [opts]
 */
export function builtinBindings(opts = {}) {
  const os = opts.os || null;
  if (cached && cached.os === os) return cached.table;
  const table = compileWebIdl(BUILTIN_WEBIDL, { os, file: '<builtin webidl>' });
  cached = { os, table };
  return table;
}

/** Layer caller-supplied WebIDL over the built-in schema. */
export function bindingsFor(target, webidlSources = []) {
  const os = target && target.os ? target.os : null;
  const tables = [builtinBindings({ os })];
  for (const source of webidlSources) {
    tables.push(compileWebIdl(source.text, { os, file: source.path }));
  }
  return mergeBindings(...tables);
}
