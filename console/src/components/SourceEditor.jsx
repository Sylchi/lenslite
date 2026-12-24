import { createMemo } from "solid-js";

/* Lightweight dependency-free source editor.
 *
 * A transparent textarea handles input, selection and IME; a synchronized
 * highlighted <pre> underneath paints syntax colors and a gutter paints line
 * numbers. No heavy editor framework or web worker is involved.
 */

const KEYWORDS = {
  assemblyscript: new Set([
    "abstract", "as", "async", "await", "break", "case", "catch", "class", "const", "continue",
    "declare", "default", "delete", "do", "else", "enum", "export", "extends", "false", "finally",
    "for", "from", "function", "get", "if", "implements", "import", "in", "instanceof", "interface",
    "is", "let", "module", "namespace", "new", "null", "of", "override", "private", "protected",
    "public", "readonly", "return", "set", "static", "super", "switch", "this", "throw", "true",
    "try", "type", "typeof", "var", "void", "while", "yield", "unmanaged",
  ]),
  javascript: new Set([
    "async", "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default",
    "delete", "do", "else", "export", "extends", "false", "finally", "for", "from", "function", "get",
    "if", "import", "in", "instanceof", "let", "module", "new", "null", "of", "return", "set",
    "static", "super", "switch", "this", "throw", "true", "try", "typeof", "undefined", "var",
    "void", "while", "with", "yield",
  ]),
  c: new Set([
    "auto", "break", "case", "char", "const", "continue", "default", "do", "double", "else", "enum",
    "extern", "float", "for", "goto", "if", "inline", "int", "long", "register", "restrict", "return",
    "short", "signed", "sizeof", "static", "struct", "switch", "typedef", "union", "unsigned", "void",
    "volatile", "while", "_Bool", "_Complex", "_Imaginary", "NULL", "true", "false",
  ]),
  cpp: new Set([
    "alignas", "alignof", "auto", "bool", "break", "case", "catch", "char", "class", "const",
    "constexpr", "const_cast", "continue", "decltype", "default", "delete", "do", "double",
    "dynamic_cast", "else", "enum", "explicit", "export", "extern", "false", "float", "for", "friend",
    "goto", "if", "inline", "int", "long", "mutable", "namespace", "new", "noexcept", "nullptr",
    "operator", "private", "protected", "public", "register", "reinterpret_cast", "return", "short",
    "signed", "sizeof", "static", "static_assert", "static_cast", "struct", "switch", "template",
    "this", "thread_local", "throw", "true", "try", "typedef", "typeid", "typename", "union",
    "unsigned", "using", "virtual", "void", "volatile", "wchar_t", "while",
  ]),
  rust: new Set([
    "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum", "extern",
    "false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut", "pub",
    "ref", "return", "self", "Self", "static", "struct", "super", "trait", "true", "type", "unsafe",
    "use", "where", "while",
  ]),
  java: new Set([
    "abstract", "assert", "boolean", "break", "byte", "case", "catch", "char", "class", "const",
    "continue", "default", "do", "double", "else", "enum", "extends", "final", "finally", "float",
    "for", "goto", "if", "implements", "import", "instanceof", "int", "interface", "long", "native",
    "new", "package", "private", "protected", "public", "return", "short", "static", "strictfp",
    "super", "switch", "synchronized", "this", "throw", "throws", "transient", "true", "false",
    "null", "try", "void", "volatile", "while", "var", "record", "sealed",
  ]),
  kotlin: new Set([
    "as", "break", "class", "continue", "do", "else", "false", "for", "fun", "if", "in", "interface",
    "is", "null", "object", "package", "return", "super", "this", "throw", "true", "try", "typealias",
    "typeof", "val", "var", "when", "while", "by", "catch", "constructor", "delegate", "dynamic",
    "field", "file", "finally", "get", "import", "init", "param", "property", "receiver", "set",
    "setparam", "where", "actual", "abstract", "annotation", "companion", "const", "crossinline",
    "data", "enum", "expect", "external", "final", "infix", "inline", "inner", "internal", "lateinit",
    "noinline", "open", "operator", "out", "override", "private", "protected", "public", "reified",
    "sealed", "suspend", "tailrec", "vararg",
  ]),
  zig: new Set([
    "addrspace", "align", "allowzero", "and", "anyframe", "anytype", "asm", "async", "await",
    "break", "callconv", "catch", "comptime", "const", "continue", "defer", "else", "enum",
    "errdefer", "error", "export", "extern", "fn", "for", "if", "inline", "linksection", "noalias",
    "noinline", "nosuspend", "opaque", "or", "orelse", "packed", "pub", "resume", "return",
    "struct", "suspend", "switch", "test", "threadlocal", "try", "union", "unreachable",
    "usingnamespace", "var", "volatile", "while",
  ]),
  wat: new Set([
    "module", "func", "param", "result", "import", "export", "memory", "data", "table", "elem",
    "global", "mut", "local", "block", "loop", "if", "then", "else", "end", "call", "call_indirect",
    "drop", "return", "br", "br_if", "br_table", "i32", "i64", "f32", "f64", "v128", "funcref",
    "externref", "type", "start", "offset", "align", "i32.const", "i64.const", "f32.const",
    "f64.const", "i32.load", "i32.store", "i32.add", "i32.sub", "i32.mul", "i32.eq", "i32.ne",
  ]),
};
const TYPES = new Set([
  "string", "number", "boolean", "any", "unknown", "never", "object", "symbol", "bigint",
  "i8", "i16", "i32", "i64", "i128", "u8", "u16", "u32", "u64", "u128", "isize", "usize", "f16", "f32", "f64", "bool", "void", "comptime_int", "comptime_float",
  "int", "long", "short", "byte", "char", "float", "double", "void", "unsigned", "signed",
  "String", "Integer", "Object", "Uint8Array", "Array", "Map", "Set", "Vec", "Option", "Result",
]);
const COLORS = {
  comment: "#6b7280",
  string: "#86efac",
  number: "#fbbf24",
  keyword: "#c084fc",
  type: "#60a5fa",
  pre: "#f472b6",
  annotation: "#f59e0b",
};
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));
}
function span(color, text) {
  return '<span style="color:' + color + '">' + esc(text) + "</span>";
}
function highlight(source, language) {
  const lang = String(language || "javascript").toLowerCase();
  const kw = KEYWORDS[lang] || KEYWORDS.javascript;
  const isWat = lang === "wat";
  const isJS = lang === "javascript" || lang === "assemblyscript";
  const isC = lang === "c" || lang === "cpp";
  const isHashPre = isC;
  const out = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const rest = source.slice(i);
    // WAT line comments
    if (isWat && rest.startsWith(";;")) {
      const end = source.indexOf("\n", i);
      const stop = end < 0 ? n : end;
      out.push(span(COLORS.comment, source.slice(i, stop)));
      i = stop;
      continue;
    }
    // Line comments
    if (!isWat && rest.startsWith("//")) {
      const end = source.indexOf("\n", i);
      const stop = end < 0 ? n : end;
      out.push(span(COLORS.comment, source.slice(i, stop)));
      i = stop;
      continue;
    }
    // Block comments
    if (!isWat && rest.startsWith("/*")) {
      const end = source.indexOf("*/", i + 2);
      const stop = end < 0 ? n : end + 2;
      out.push(span(COLORS.comment, source.slice(i, stop)));
      i = stop;
      continue;
    }
    // Preprocessor directives at line start
    if (isHashPre && source[i] === "#" && (i === 0 || source[i - 1] === "\n")) {
      const end = source.indexOf("\n", i);
      const stop = end < 0 ? n : end;
      out.push(span(COLORS.pre, source.slice(i, stop)));
      i = stop;
      continue;
    }
    // Strings / chars
    const ch = source[i];
    if (ch === '"' || ch === "'" || (isJS && ch === "`")) {
      let j = i + 1;
      while (j < n) {
        if (source[j] === "\\") {
          j += 2;
          continue;
        }
        if (source[j] === ch) {
          j++;
          break;
        }
        if (source[j] === "\n" && ch !== "`")
          break;
        j++;
      }
      out.push(span(COLORS.string, source.slice(i, j)));
      i = j;
      continue;
    }
    // Annotations (@external etc.)
    if (ch === "@" && /[A-Za-z_]/.test(source[i + 1] || "")) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(source[j]))
        j++;
      const word = source.slice(i, j);
      out.push(span(COLORS.annotation, word));
      i = j;
      continue;
    }
    // Numbers
    if (/[0-9]/.test(ch)) {
      const m = /^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)[A-Za-z0-9_]*/.exec(rest);
      if (m) {
        out.push(span(COLORS.number, m[0]));
        i += m[0].length;
        continue;
      }
    }
    // Identifiers / keywords
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$-]/.test(source[j]))
        j++;
      const word = source.slice(i, j);
      if (kw.has(word)) {
        out.push(span(COLORS.keyword, word));
      }
      else if (TYPES.has(word)) {
        out.push(span(COLORS.type, word));
      }
      else {
        out.push(esc(word));
      }
      i = j;
      continue;
    }
    // Plain text / punctuation (batch runs for speed)
    let j = i + 1;
    while (j < n) {
      const c = source[j];
      if (/[A-Za-z0-9_$@#"'`]/.test(c))
        break;
      if (c === "/" && (source[j + 1] === "/" || source[j + 1] === "*"))
        break;
      if (isWat && c === ";" && source[j + 1] === ";")
        break;
      j++;
    }
    out.push(esc(source.slice(i, j)));
    i = j;
  }
  return out.join("");
}

export function SourceEditor(props) {
  let taRef;
  let preRef;
  let gutterRef;
  const lines = createMemo(() => Math.max(1, String(props.value || "").split("\n").length));
  const lineNumbers = createMemo(() => {
    const count = lines();
    let out = "";
    for (let i = 1; i <= count; i++)
      out += i + "\n";
    return out;
  });
  const html = createMemo(() => highlight(String(props.value || ""), props.language) + "\n");
  function syncScroll() {
    const ta = taRef;
    if (!ta)
      return;
    if (preRef) {
      preRef.scrollTop = ta.scrollTop;
      preRef.scrollLeft = ta.scrollLeft;
    }
    if (gutterRef)
      gutterRef.scrollTop = ta.scrollTop;
  }
  function onKeyDown(e) {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      props.onCompile?.();
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      const el = e.currentTarget;
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const value = String(props.value || "");
      const next = value.slice(0, start) + "  " + value.slice(end);
      props.onChange?.(next);
      requestAnimationFrame(() => {
        try {
          el.selectionStart = el.selectionEnd = start + 2;
        }
        catch { /* ignore */ }
        syncScroll();
      });
      return;
    }
    props.onKeyDown?.(e);
  }
  return (
    <div
      class="relative flex h-[48vh] min-h-[340px] w-full overflow-hidden bg-[#0e1116] font-mono text-[12px] leading-[1.65] text-foreground/90"
      style={{ "tab-size": 2 }}
    >
      <div
        ref={gutterRef}
        aria-hidden="true"
        class="thin-scroll w-[3.25rem] shrink-0 overflow-hidden border-r border-border/60 bg-[#0b0e13] py-4 pr-2.5 text-right text-[11px] leading-[1.65] text-muted-foreground/60 select-none"
      >
        <pre class="m-0 font-mono leading-[1.65] whitespace-pre">{lineNumbers()}</pre>
      </div>
      <div class="relative min-w-0 flex-1">
        <pre
          ref={preRef}
          aria-hidden="true"
          class="pointer-events-none absolute inset-0 m-0 overflow-hidden p-4 font-mono leading-[1.65] whitespace-pre"
          style={{ "scrollbar-width": "none" }}
        >
          <code innerHTML={html()} />
        </pre>
        <textarea
          ref={taRef}
          aria-label={props["aria-label"] || "Source code"}
          spellcheck={false}
          autocomplete="off"
          autocapitalize="off"
          wrap="off"
          value={props.value}
          onInput={(e) => props.onChange?.(e.currentTarget.value)}
          onKeyDown={onKeyDown}
          onScroll={syncScroll}
          class="thin-scroll absolute inset-0 h-full w-full resize-none overflow-auto border-0 bg-transparent p-4 font-mono leading-[1.65] whitespace-pre outline-none"
          style={{
            color: "transparent",
            "-webkit-text-fill-color": "transparent",
            "caret-color": "#f4f4f5",
            "tab-size": 2,
          }}
        />
      </div>
    </div>
  );
}
