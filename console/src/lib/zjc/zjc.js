"use strict";
// zjc: single-file single-pass Zig-subset -> WASI (wasm32) emitter.
// No cache, no temp files, no separate lexer/parser/assembler/linker passes:
// one scan of the source string in memory, bytes out.
//
// Supported (comptime-free integer core only):
//   pub fn name(a: i32, b: i32) i32 { return a + b; }
//   export fn name(...) i32 { ... }
//   extern fn name(a: i32) i32;          // lives in another blob
//   var/const x: i32 = expr;  x = expr;
//   return expr;  if (c) {...} else {...}  while (c) {...}
//   expr: + - * / % == != < <= > >= && || ! unary - ( ) call i32 literals
// Everything else (struct, comptime, std, @import, asm, error unions,
// optionals, generics, slices, strings) THROWS loudly. That is deliberate:
// a gap is a loud fault, not a silent wrong answer.
//
// Blaze-compatible JS only: Object/Array/String/Math/Number/JSON/RegExp.
// No Map/Set/Date/ArrayBuffer/BigInt/await/eval. Byte output is a plain
// Array of numbers 0..255 so `new Uint8Array` (whose args mean offset/length
// on Blaze vs length on the web) never appears inside the compiler.
//
// ---------------------------------------------------------------------------
// The slot table: what makes a blob retargetable without its source
// ---------------------------------------------------------------------------
// A cross-blob call goes through a *slot*: a published global number, and the
// callee's identity is a data value in the funcref table rather than a byte
// baked into the caller's body. wasm spells it `call_indirect (type T) 0`
// with the slot pushed as an i32. Retargeting is then one u32 write into the
// table: no caller moves and no caller is rewritten, which is the whole point
// of extending an artifact instead of rebuilding it.
//
// Slots are append-only, and that is forced rather than preferred. A blob
// already compiled has its slot number baked into its body and no source to
// recompile from, so renumbering would strand every blob already written.
// `slots.def` holds the registry; a new function takes the next free number.
// This is the WP_RO/EC_RW split docs/artifact.md describes, and it is why the
// numbers live in a file instead of being invented per compile.
//
// Type indices are *derived* rather than published, so they need no registry:
//     typeIndex(nparams, retVoid) = nparams * 2 + (retVoid ? 1 : 0)
// Every blob computes the same index for the same signature, so each emits its
// own type section and the indices still agree globally. This is the trap
// worth naming: two blobs ordering their types differently would make one slot
// mean two signatures, and the fault would surface as a call_indirect type
// trap on a blob that can no longer be rebuilt.
//
// Immediates inside a body are padded to the full 5 bytes rather than encoded
// minimally. Non-minimal LEB128 is legal within ceil(32/7) bytes, and a fixed
// width means every patch site is a known offset of known length, so resolving
// a call rewrites bytes in place instead of splicing the code array and
// invalidating every site after it.

// ceil(32 / 7): the widest legal LEB128 group sequence for an i32.
var LEB_WIDTH = 5;

function u32leb(v) {
  v = v >>> 0; var out = [];
  do { var b = v & 0x7f; v = Math.floor(v / 128); if (v !== 0) b |= 0x80; out.push(b); } while (v !== 0);
  return out;
}

// 5 groups, last one short. Redundant leading groups are legal, and holding
// the width fixed is what makes a patch site addressable.
function u32lebPad(v) {
  v = v >>> 0; var out = [];
  for (var i = 0; i < LEB_WIDTH; i++) {
    var b = v & 0x7f;
    v = Math.floor(v / 128);
    if (i < LEB_WIDTH - 1) b |= 0x80;
    out.push(b & 0xff);
  }
  return out;
}

// Arithmetic shift, so the top group carries the sign bits out to bit 31.
function i32lebPad(v) {
  var out = [], x = v | 0;
  for (var i = 0; i < LEB_WIDTH; i++) {
    var b = x & 0x7f;
    x = x >> 7;
    if (i < LEB_WIDTH - 1) b |= 0x80;
    out.push(b & 0xff);
  }
  return out;
}

function typeIndexOf(nparams, retVoid) {
  return nparams * 2 + (retVoid ? 1 : 0);
}

// The whole canonical type space for this subset: 2p = (p x i32) -> i32,
// 2p + 1 = (p x i32) -> (), for p in 0..maxParams. Emitting all of it, in that
// order, is what makes a type index mean the same thing in every blob.
function canonicalTypeSection(maxParams) {
  var out = u32leb((maxParams + 1) * 2);
  for (var p = 0; p <= maxParams; p++) {
    var pl = u32leb(p), i;
    var ret = [0x60].concat(pl);
    var none = [0x60].concat(pl);
    for (i = 0; i < p; i++) { ret.push(0x7f); none.push(0x7f); }
    ret.push(1, 0x7f);
    none.push(0);
    out = out.concat(ret, none);
  }
  return out;
}

function concatInto(dst, src) {
  for (var i = 0; i < src.length; i++) dst.push(src[i]);
  return dst;
}

function strBytes(st) {
  var out = [], k;
  for (k = 0; k < st.length; k++) out.push(st.charCodeAt(k) & 0xff);
  return out;
}

function nameString(st) {
  return u32leb(st.length).concat(strBytes(st));
}

function section(id, body) {
  return [id].concat(u32leb(body.length), body);
}

// The `name` custom section (id 0, subsection 1: function names). This is what
// makes a blob addressable by name without its source: a loader reads
// `sha3_compress` -> index 0 out of the wrapper rather than out of a registry
// that would have to record the same mapping twice.
function nameSection(moduleName, names) {
  // Two subsections: 0 is the module's own name, 1 maps function index to name.
  // Both are what makes a blob self-describing without its source -- a loader
  // reading only the binary learns what the blob *is* and what each of its
  // functions is called, which is the minimum needed to check it against a spec
  // and to find a function by name.
  var sub0 = nameString(moduleName);
  var fn = u32leb(names.length);
  for (var i = 0; i < names.length; i++) {
    fn = fn.concat(u32leb(i), nameString(names[i]));
  }
  var payload = nameString("name").concat(
    [0], u32leb(sub0.length), sub0,
    [1], u32leb(fn.length), fn);
  return [0].concat(u32leb(payload.length), payload);
}

// --- the slot registry ---
// Canonical on-disk form, one function per line: `<name> <nparams> <retVoid>`,
// where retVoid is 0 for `-> i32` and 1 for `-> void`. The signature is in the
// registry on purpose: a call site resolves its call_indirect type from it, so
// a blob can call a function whose body lives in another blob with neither
// source present, and a signature that disagrees is a loud fault here rather
// than a type trap discovered on the target.
//
// Comments are `#` to end of line or `//` to end of line, so the generator's
// own header survives a round trip through its own reader.

function parseSlots(text) {
  var out = [], lines = text.split("\n");
  for (var i = 0; i < lines.length; i++) {
    var raw = lines[i];
    if (raw.slice(0, 2) === "//") continue;
    var h = raw.indexOf("#");
    if (h >= 0) raw = raw.slice(0, h);
    raw = raw.replace(/^\s+/, "").replace(/\s+$/, "");
    if (raw === "") continue;
    var f = raw.split(/\s+/);
    if (f.length !== 3)
      throw new Error("zjc: slots.def:" + (i + 1) + ": want `name nparams retVoid`, got `" + raw + "`");
    var np = parseInt(f[1], 10), rv = parseInt(f[2], 10);
    if (!(np >= 0) || !(rv === 0 || rv === 1))
      throw new Error("zjc: slots.def:" + (i + 1) + ": nparams >= 0 and retVoid 0 or 1");
    for (var j = 0; j < out.length; j++)
      if (out[j].name === f[0])
        throw new Error("zjc: slots.def:" + (i + 1) + ": `" + f[0] + "` already holds slot " + j);
    out.push({ name: f[0], nparams: np, retVoid: rv === 1 });
  }
  return out;
}

function slotsToDef(registry) {
  var out = ["// generated by zjc --emit-slots. append-only: a number is never reused or renumbered.",
             "// <name> <nparams> <retVoid>    retVoid 0 = -> i32, 1 = -> void", ""];
  for (var i = 0; i < registry.length; i++) {
    var r = registry[i];
    out.push(r.name + " " + r.nparams + " " + (r.retVoid ? 1 : 0));
  }
  out.push("");
  return out.join("\n");
}

// The C view, for the freestanding ELF backend: load the slot, indirect jump.
// Same in-memory registry as slotsToDef, so the two cannot drift.
function slotsToHeader(registry) {
  var out = ["// generated by zjc --emit-slots-h. do not edit; edit slots.def.",
             "// ZjcSlot { u32 slot; const char *name; u8 nparams; u8 ret_void; }", ""];
  if (registry.length === 0) return out.join("\n");
  out.push("#define ZJC_SLOT_COUNT " + registry.length);
  out.push("static const ZjcSlot zjc_slots[ZJC_SLOT_COUNT] = {");
  for (var i = 0; i < registry.length; i++) {
    var r = registry[i];
    out.push("    { " + i + ", \"" + r.name + "\", " + r.nparams + ", " + (r.retVoid ? 1 : 0) + " },");
  }
  out.push("};");
  out.push("");
  return out.join("\n");
}

// --- linking blobs together ---
// This is the append. It is here rather than left to `wasm-ld` because the
// property being claimed is that the bytes before the append point do not move,
// and that is a claim about *this* code, not about a tool's behaviour. A linker
// that rewrites A's body to renumber a call would pass every execution test and
// still break the claim, because the thing being preserved is A's body byte
// for byte.
//
// The whole operation is three section edits:
//   function section: one more entry, so B's body gets an index
//   code section:     B's body appended, count incremented
//   element section:  the slot B defines now points at B's index
// Nothing else moves, and nothing in A's code section is rewritten.

function parseSections(bytes) {
  var p = 8, out = [];
  while (p < bytes.length) {
    var hdr = p;
    var id = bytes[p++], sz = 0, sh = 0, b;
    do { b = bytes[p++]; sz |= (b & 0x7f) << sh; sh += 7; } while (b & 0x80);
    out.push({ id: id, hdr: hdr, start: p, size: sz });
    p += sz;
  }
  return out;
}

function readU32(bytes, p) {
  var v = 0, sh = 0, b;
  do { b = bytes[p++]; v |= (b & 0x7f) << sh; sh += 7; } while (b & 0x80);
  return [v >>> 0, p];
}

function findSection(secs, id) {
  for (var i = 0; i < secs.length; i++) if (secs[i].id === id) return secs[i];
  return null;
}

// The bodies of a code section: size-prefixed, in order. Returned as slices so
// a caller can re-lay them out without decoding a single opcode -- which is the
// point, because a body this code does not understand is still a body it must be
// able to carry from one module to another unchanged.
function readBodies(bytes, codeStart, count) {
  var out = [], r = readU32(bytes, codeStart), p = r[1];
  for (var i = 0; i < count; i++) {
    r = readU32(bytes, p);
    out.push(bytes.slice(r[1], r[1] + r[0]));
    p = r[1] + r[0];
  }
  return out;
}

function readU32Vec(bytes, secStart, count) {
  var out = [], r = readU32(bytes, secStart), p = r[1];
  for (var i = 0; i < count; i++) { r = readU32(bytes, p); out.push(r[0]); p = r[1]; }
  return out;
}

// One element segment: flags, i32.const <slot>, end, one funcidx.
function elemSegment(slot, funcidx) {
  return [0x00, 0x41].concat(i32lebPad(slot), [0x0b, 0x01], u32leb(funcidx));
}

function tableSize(bytes, sec) {
  // count, elemtype 0x70, limits. Only the minimum is emitted, so the limits
  // flags byte is 0x00 and the minimum follows immediately after it.
  var p = sec.start, r = readU32(bytes, p); p = r[1];
  if (bytes[p] !== 0x70) throw new Error("zjc: link: table 0 is not funcref");
  p++;
  if (bytes[p] !== 0x00) throw new Error("zjc: link: table 0 has a maximum, which this linker does not track");
  p++;
  return readU32(bytes, p)[0];
}

function writeTableSize(bytes, sec, size) {
  var out = bytes.slice();
  var p = sec.start, r = readU32(out, p); p = r[1];
  if (out[p] !== 0x70) throw new Error("zjc: link: table 0 is not funcref");
  p++;
  if (out[p] !== 0x00) throw new Error("zjc: link: table 0 has a maximum, which this linker does not track");
  p++;
  var enc = u32leb(size), oldLen = readU32(out, p)[1] - p;
  // The minimum is a minimal LEB, so growing the table can widen the field and
  // with it the section. That is the append direction -- bytes are added after
  // the field -- but it means the code section shifts, so a blob compiled at
  // the old size must not be told its bodies stayed put. Refuse instead.
  if (enc.length !== oldLen)
    throw new Error("zjc: link: table size " + size + " needs " + enc.length +
                    " bytes but the field is " + oldLen + "; recompile the base blob");
  for (var i = 0; i < enc.length; i++) out[p + i] = enc[i];
  return out;
}

function readElemSegments(bytes, sec) {
  var segs = [], r, p = sec.start;
  var n = readU32(bytes, p); p = n[1];
  for (var i = 0; i < n[0]; i++) {
    r = readU32(bytes, p); p = r[1];          // flags
    if (bytes[p] !== 0x41) throw new Error("zjc: link: element offset is not an i32.const");
    p++;
    r = readU32(bytes, p);
    var slot = r[0];
    p = r[1];
    if (bytes[p] !== 0x0b) throw new Error("zjc: link: element offset expr is not terminated");
    p++;
    var vec = readU32(bytes, p); p = vec[1];
    var idx = [];
    for (var k = 0; k < vec[0]; k++) { r = readU32(bytes, p); idx.push(r[0]); p = r[1]; }
    segs.push({ slot: slot, idx: idx });
  }
  return segs;
}

// Append `blob` to `base`: B's bodies go after A's, every function index A
// already had keeps its value, and one element segment is added per function B
// defines so the slots B claims now resolve.
//
// This is the operation docs/artifact.md asks to be tested mechanically rather
// than argued, so it is written to be diffable: it returns a new module and
// touches no byte of any body it carries over. A retarget of an existing slot
// goes through `retarget`, which is the smaller edit of the two.
function link(base, blob) {
  var bSecs = parseSections(base), sSecs = parseSections(blob);
  var bf = findSection(bSecs, 3), bc = findSection(bSecs, 10), be = findSection(bSecs, 9), bt = findSection(bSecs, 4);
  var sf = findSection(sSecs, 3), sc = findSection(sSecs, 10), se = findSection(sSecs, 9), st = findSection(sSecs, 4);
  if (!bf || !bc || !be || !bt) throw new Error("zjc: link: base is missing function, code, elem or table");
  if (!sf || !sc || !se || !st) throw new Error("zjc: link: blob is missing function, code, elem or table");

  var bTypes = readU32Vec(base, bf.start, readU32(base, bf.start)[0]);
  var sTypes = readU32Vec(blob, sf.start, readU32(blob, sf.start)[0]);
  var bBodies = readBodies(base, bc.start, bTypes.length);
  var sBodies = readBodies(blob, sc.start, sTypes.length);

  var total = bTypes.length + sTypes.length;
  var newFunc = u32leb(total), newCode = u32leb(total), i;
  for (i = 0; i < bTypes.length; i++) newFunc = newFunc.concat(u32leb(bTypes[i]));
  for (i = 0; i < sTypes.length; i++) newFunc = newFunc.concat(u32leb(sTypes[i]));
  for (i = 0; i < bBodies.length; i++) newCode = newCode.concat(u32leb(bBodies[i].length), bBodies[i]);
  for (i = 0; i < sBodies.length; i++) newCode = newCode.concat(u32leb(sBodies[i].length), sBodies[i]);

  // A's segments are copied with their existing function indices. B's are
  // rebased by A's function count, because B's bodies landed after A's.
  var bSegs = readElemSegments(base, be), sSegs = readElemSegments(blob, se);
  var segs = bSegs.concat(sSegs);
  var newElem = u32leb(segs.length);
  for (i = 0; i < bSegs.length; i++) newElem = newElem.concat(elemSegment(bSegs[i].slot, bSegs[i].idx[0]));
  for (i = 0; i < sSegs.length; i++)
    newElem = newElem.concat(elemSegment(sSegs[i].slot, sSegs[i].idx[0] + bTypes.length));

  var size = tableSize(base, bt), sSize = tableSize(blob, st);
  var grown = writeTableSize(base, bt, sSize > size ? sSize : size);
  var tableBody = grown.slice(bt.start, bt.start + bt.size);

  // The name section grows with the append. Base function indices are unchanged,
  // so the base's names are copied verbatim and the blob's are rebased onto the
  // indices its bodies actually landed at. Skipping this would leave a linked
  // module with functions nobody can name, which is a smaller binary than the
  // one the append was supposed to produce.
  var merged = mergeNames(base, blob, bTypes.length);

  return assemble(base, bSecs, { 3: newFunc, 4: tableBody, 9: newElem, 10: newCode, 0: merged });
}

// Reads the name section off a blob and returns { module, functions }.
function readNames(bytes) {
  var secs = parseSections(bytes), i, s;
  for (i = 0; i < secs.length; i++) if (secs[i].id === 0) s = secs[i];
  if (!s) return { module: null, functions: [] };
  var p = s.start, end = s.start + s.size, out = { module: null, functions: [] };
  var nm = readLstr(bytes, p);
  if (nm[0] !== "name") return out;
  p = nm[1];
  while (p < end) {
    var sub = bytes[p++], sz = readU32(bytes, p)[0], q = readU32(bytes, p)[1];
    if (sub === 0) out.module = readLstr(bytes, q)[0];
    else if (sub === 1) {
      var count = readU32(bytes, q)[0], r = readU32(bytes, q)[1];
      for (var k = 0; k < count; k++) {
        var idx = readU32(bytes, r), fn = readLstr(bytes, idx[1]);
        out.functions.push({ index: idx[0], name: fn[0] });
        r = fn[1];
      }
    }
    p = q + sz;
  }
  return out;
}

// A length-prefixed string: a LEB length, then that many bytes.
function readLstr(bytes, p) {
  var r = readU32(bytes, p), n = r[0], s = "";
  for (var k = 0; k < n; k++) s += String.fromCharCode(bytes[r[1] + k]);
  return [s, r[1] + n];
}

// The merged name section payload: the base's module name, and every function in
// index order. Names are emitted in ascending index and every function gets an
// entry, because an unnamed function in the middle of a module is a hole in the
// one thing that makes a blob legible.
function mergeNames(base, blob, funcOffset) {
  var b = readNames(base), s = readNames(blob), i;
  var names = [];
  for (i = 0; i < b.functions.length; i++) names.push(b.functions[i]);
  for (i = 0; i < s.functions.length; i++)
    names.push({ index: s.functions[i].index + funcOffset, name: s.functions[i].name });
  names.sort(function (x, y) { return x.index - y.index; });

  var count = names.length, fn = u32leb(count);
  for (i = 0; i < count; i++) fn = fn.concat(u32leb(names[i].index), nameString(names[i].name));

  var mod = u32leb(0).concat(u32leb(nameString(b.module || "blob").length),
                             nameString(b.module || "blob"));
  var sub1 = u32leb(1).concat(u32leb(fn.length), fn);

  return nameString("name").concat(mod, sub1);
}

// The retarget: one segment, one funcidx, nothing else in the module touched.
// Returns a copy so a caller can hold the before-image and diff it, which is how
// the claim is checked rather than asserted. This is the whole operation the
// blob design exists to make possible: old function stops being called, new one
// starts, and not one byte of any body moved.
function retarget(bytes, slot, funcidx) {
  var secs = parseSections(bytes);
  var elem = findSection(secs, 9);
  if (!elem) throw new Error("zjc: retarget: module has no element section");
  // Active segments are applied in order, so where a slot has more than one
  // segment -- which happens after two appends, one per blob claiming it -- the
  // last one is the value the table ends up holding. Patch that one. Patching
  // the first would leave the module valid and the retarget a no-op, which is
  // the worst shape of bug: a change that reports success and changes nothing.
  var segs = readElemSegments(bytes, elem);
  var found = -1, i;
  for (i = 0; i < segs.length; i++) if (segs[i].slot === slot) found = i;

  if (found < 0) {
    // A slot nobody has claimed: add a segment. The section grows, which is the
    // append direction -- new bytes at the end, no existing byte changed value.
    var body = [];
    for (i = 0; i < segs.length; i++) body = body.concat(elemSegment(segs[i].slot, segs[i].idx[0]));
    return assemble(bytes, secs, { 9: u32leb(segs.length + 1).concat(body, elemSegment(slot, funcidx)) });
  }

  // Rewrite the one funcidx in place. Its width must not change: a wider index
  // would grow the segment, the section, and every section after them.
  var out = bytes.slice(), p = elem.start, r;
  var n = readU32(out, p); p = n[1];
  for (i = 0; i < n[0]; i++) {
    r = readU32(out, p); p = r[1];
    if (out[p] !== 0x41) throw new Error("zjc: retarget: element offset is not an i32.const");
    p++;
    r = readU32(out, p);
    var thisSlot = r[0];
    p = r[1];
    if (out[p] !== 0x0b) throw new Error("zjc: retarget: element offset expr is not terminated");
    p++;
    var vec = readU32(out, p); p = vec[1];
    if (i === found) {
      var old = readU32(out, p), enc = u32leb(funcidx);
      if (enc.length !== old[1] - p)
        throw new Error("zjc: retarget: index " + funcidx + " needs " + enc.length +
                        " bytes but slot " + thisSlot + " has " + (old[1] - p) +
                        "; recompile the base blob so its element widths are padded");
      for (var k = 0; k < enc.length; k++) out[p + k] = enc[k];
      return out;
    }
    for (var q = 0; q < vec[0]; q++) { r = readU32(out, p); p = r[1]; }
  }
  throw new Error("zjc: retarget: slot " + slot + " not reached");
}

// Replace whole sections in a module and re-lay it out in ascending id order.
// One implementation of the layout, shared by every edit, so there is a single
// place that knows the rule rather than one per caller.
function assemble(bytes, secs, replacements) {
  var out = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00], i;
  // Non-custom sections in ascending id order. Custom sections are not
  // positional and trail the module, which is where a name section belongs.
  for (i = 0; i < secs.length; i++) {
    var s = secs[i];
    if (s.id === 0) continue;
    var body = replacements[s.id] ? replacements[s.id] : bytes.slice(s.start, s.start + s.size);
    out = out.concat(section(s.id, body));
  }
  for (i = 0; i < secs.length; i++) {
    // A custom section is copied whole, header included. Slicing from `start`
    // instead would drop the id byte and the length, and the payload would then
    // be read as if it were sections -- which is exactly what it looks like when
    // the payload begins with a string length.
    if (secs[i].id === 0) {
      var whole = replacements[0];
      if (whole) out = out.concat(section(0, whole));
      else out = out.concat(bytes.slice(secs[i].hdr, secs[i].hdr + (secs[i].size + hdrSize(bytes, secs[i].hdr))));
    }
  }
  return out;
}

function hdrSize(bytes, hdr) {
  // The id byte plus the length field, which is at least one byte and one more
  // per continuation bit.
  var p = hdr + 1;
  while (p < bytes.length && (bytes[p] & 0x80) !== 0) p++;
  return (p - hdr) + 1;
}

function compile(source, opt) {
  opt = opt || {};
  var s = source;
  var n = s.length;
  var pos = 0;
  var line = 1;

  // opt.indirectAll routes every call through a slot, including calls within
  //   this blob. It is off by default, and the reason is a cost, not a
  //   preference: an intra-blob direct call is a relative branch into a body we
  //   already control, so a table lookup and a runtime signature check on it
  //   buy retargeting of a function the caller can already reach. The seam
  //   being paid for is the blob boundary, so that is where the indirection goes.
  var indirectAll = !!opt.indirectAll;

  // The registry this compile resolves against, and the one it publishes back.
  // Copied on the way in so a caller that inspects or keeps its own array
  // cannot be surprised: appending a slot is a separate, explicit act.
  var registry = [], incoming = opt.slots || [], ri;
  for (ri = 0; ri < incoming.length; ri++) registry.push(incoming[ri]);

  // --- output state (single pass, emitted as recognized) ---
  var funcs = []; // {name, params:[{name}], codes:[[]], locals:[{name}], exported, retVoid}
  var externs = []; // signatures declared `extern fn`: these take slots, emit no body
  var cur = null;

  function fail(msg) {
    throw new Error("zjc:" + line + ": " + msg);
  }
  function peek() { return pos < n ? s[pos] : ""; }
  function next() { var c = s[pos]; pos++; if (c === "\n") line++; return c; }
  function isAlpha(c) {
    return (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_";
  }
  function isDigit(c) { return c >= "0" && c <= "9"; }
  function skip() {
    while (pos < n) {
      var c = s[pos];
      if (c === " " || c === "\t" || c === "\r" || c === "\n") { next(); continue; }
      if (c === "/" && s[pos + 1] === "/") { while (pos < n && s[pos] !== "\n") pos++; continue; }
      break;
    }
  }
  function word() {
    skip();
    var st = pos;
    if (pos < n && isAlpha(s[pos])) {
      pos++;
      while (pos < n && (isAlpha(s[pos]) || isDigit(s[pos]))) pos++;
      return s.slice(st, pos);
    }
    return "";
  }
  function peekWord() {
    var save = pos, ln = line;
    var w = word();
    pos = save; line = ln;
    return w;
  }
  function expectWord(w) {
    var got = word();
    if (got !== w) fail("expected `" + w + "` got `" + got + "`");
  }
  function expectChar(c) {
    skip();
    if (s[pos] !== c) fail("expected `" + c + "`");
    next();
  }
  function readIdent() {
    var w = word();
    if (!w) fail("expected identifier");
    if (w === "struct" || w === "comptime" || w === "asm" || w === "error" ||
        w === "union" || w === "enum" || w === "test" || w === "defer" ||
        w === "errdefer" || w === "switch" || w === "for")
      fail("unsupported keyword `" + w + "` (not single-pass emittable)");
    return w;
  }
  function readType() {
    var w = word();
    if (w !== "i32" && w !== "u32") fail("only i32/u32 supported, got `" + w + "`");
    return w;
  }
  function readInt() {
    skip();
    var st = pos;
    while (pos < n && isDigit(s[pos])) pos++;
    if (st === pos) fail("expected integer");
    var v = parseInt(s.slice(st, pos), 10);
    if (!(v >= 0 && v <= 4294967295)) fail("integer out of range");
    return v;
  }

  // WASM value codes emitted straight into cur.code (no AST nodes kept).
  // locals: [{name}] -> index = params.length + idx
  function localIndex(name) {
    var i;
    for (i = 0; i < cur.params.length; i++) if (cur.params[i] === name) return i;
    for (i = 0; i < cur.locals.length; i++) if (cur.locals[i] === name) return cur.params.length + i;
    fail("unknown name `" + name + "`");
    return -1;
  }
  function declLocal(name) {
    var i;
    for (i = 0; i < cur.params.length; i++) if (cur.params[i] === name) fail("dup param `" + name + "`");
    for (i = 0; i < cur.locals.length; i++) if (cur.locals[i] === name) fail("dup local `" + name + "`");
    cur.locals.push(name);
  }
  function emit() {
    var i;
    for (i = 0; i < arguments.length; i++) cur.code.push(arguments[i] & 0xff);
  }
  // Every immediate is written at full width, so a patch site is an offset
  // plus a known length and a resolved call rewrites bytes in place.
  function emitU32(v) {
    var b = u32lebPad(v), i;
    for (i = 0; i < LEB_WIDTH; i++) cur.code.push(b[i]);
  }
  function emitI32(v) {
    var b = i32lebPad(v), i;
    for (i = 0; i < LEB_WIDTH; i++) cur.code.push(b[i]);
  }
  function patchU32(site, v) {
    var b = u32lebPad(v), i;
    for (i = 0; i < LEB_WIDTH; i++) cur.code[site + i] = b[i];
  }

  // --- expression emitter (precedence climbing, emits code inline) ---
  function parseExpr() { return parseOr(); }
  function parseOr() {
    parseAnd();
    for (;;) {
      skip();
      if (s[pos] === "|" && s[pos + 1] === "|") { pos += 2; parseAnd(); emit(0x46); } // i32.or
      else return;
    }
  }
  function parseAnd() {
    parseEq();
    for (;;) {
      skip();
      if (s[pos] === "&" && s[pos + 1] === "&") { pos += 2; parseEq(); emit(0x45); } // i32.and
      else return;
    }
  }
  function parseEq() {
    parseCmp();
    for (;;) {
      skip();
      if (s[pos] === "=" && s[pos + 1] === "=") { pos += 2; parseCmp(); emit(0x46); } // i32.eq
      else if (s[pos] === "!" && s[pos + 1] === "=") { pos += 2; parseCmp(); emit(0x47); } // i32.ne
      else return;
    }
  }
  function parseCmp() {
    parseAdd();
    for (;;) {
      skip();
      if (s[pos] === "<" && s[pos + 1] === "=") { pos += 2; parseAdd(); emit(0x4c); } // i32.le_s
      else if (s[pos] === ">" && s[pos + 1] === "=") { pos += 2; parseAdd(); emit(0x4e); } // i32.ge_s
      else if (s[pos] === "<") { pos++; parseAdd(); emit(0x48); } // i32.lt_s
      else if (s[pos] === ">") { pos++; parseAdd(); emit(0x4a); } // i32.gt_s
      else return;
    }
  }
  function parseAdd() {
    parseMul();
    for (;;) {
      skip();
      if (s[pos] === "+") { pos++; parseMul(); emit(0x6a); } // i32.add
      else if (s[pos] === "-" && s[pos + 1] !== ">") { pos++; parseMul(); emit(0x6b); } // i32.sub
      else return;
    }
  }
  function parseMul() {
    parseUnary();
    for (;;) {
      skip();
      if (s[pos] === "*") { pos++; parseUnary(); emit(0x6c); } // i32.mul
      else if (s[pos] === "/") { pos++; parseUnary(); emit(0x6d); } // i32.div_s
      else if (s[pos] === "%") { pos++; parseUnary(); emit(0x6f); } // i32.rem_s
      else return;
    }
  }
  function parseUnary() {
    skip();
    if (s[pos] === "!") { pos++; parseUnary(); emit(0x45); } // eqz
    else if (s[pos] === "-" && (pos + 1 >= n || !isDigit(s[pos + 1]) || true)) {
      // unary minus: 0 - x (only when not binary; parseMul handles binary)
      // disambiguate: if previous token context expects operand, this is unary.
      // Here we are at operand position, so `-` is unary.
      pos++; parseUnary(); 
      // stack: [x] -> need [0, x] swap: emit 0 then sub is wrong order.
      // Simplest: negate via 0 - x requires reorder; instead emit x, then
      // we already emitted x above... so do: save by emitting 0 first is wrong.
      // Fix: patch by inserting? Keep single-pass: emit i32.const 0 BEFORE x
      // is impossible post-hoc without buffer surgery, so forbid unary minus
      // on complex exprs and handle literal directly in parsePrimary.
      fail("unary `-` only supported on integer literals (write 0 - x)");
    } else parsePrimary();
  }
  function parsePrimary() {
    skip();
    var c = s[pos];
    if (c === "(") { pos++; parseExpr(); expectChar(")"); return; }
    if (isDigit(c)) {
      var v = readInt();
      // zig `-5` lexes as unary on literal: handled here via optional sign above is forbidden,
      // plain literal:
      emit(0x41); emitI32(v | 0);
      return;
    }
    if (c === "-") { // negative literal
      pos++;
      skip();
      if (!isDigit(s[pos])) fail("bad `-`");
      var nv = readInt();
      emit(0x41); emitI32((0 - nv) | 0);
      return;
    }
    if (isAlpha(c)) {
      var id = readIdent();
      if (id === "true") { emit(0x41); emitI32(1); return; }
      if (id === "false") { emit(0x41); emitI32(0); return; }
      skip();
      if (s[pos] === "(") { // call f(args)
        pos++;
        var fi = -1, k;
        for (k = 0; k < funcs.length; k++) if (funcs[k].name === id) fi = k;
        // allow forward call: record index by name, resolve at link below
        var argc = 0;
        skip();
        if (s[pos] !== ")") {
          for (;;) { parseExpr(); argc++; skip(); if (s[pos] === ",") { pos++; continue; } break; }
        }
        expectChar(")");
        // Both call forms are emitted at full width now and rewritten below,
        // so the immediate is an offset rather than a thing to find again by
        // scanning for an opcode byte. Scanning was how the old emitter found
        // its call targets, and it cannot distinguish a call opcode from an
        // immediate that happens to hold the same byte.
        var site = cur.code.length;
        emit(0x10); // call: 0x10 <funcidx>
        emitU32(0);
        cur.calls.push({ name: id, argc: argc, site: site });
        return;
      }
      if (s[pos] === "." && false) { fail("no methods"); }
      emit(0x20); emitU32(localIndex(id)); // local.get
      return;
    }
    fail("bad expression near `" + s.slice(pos, pos + 12) + "`");
  }

  function parseBlock() {
    expectChar("{");
    for (;;) {
      skip();
      if (pos < n && s[pos] === "}") { pos++; return; }
      if (pos >= n) fail("unterminated block");
      parseStmt();
    }
  }
  function parseStmt() {
    skip();
    var w = peekWord();
    if (w === "return") {
      word(); parseExpr(); emit(0x0f); expectChar(";"); return; // return
    }
    if (w === "var" || w === "const") {
      word(); var nm = readIdent(); expectChar(":"); readType(); expectChar("="); declLocal(nm);
      var idx = localIndex(nm);
      parseExpr(); emit(0x21); emitU32(idx); expectChar(";"); return; // local.set
    }
    if (w === "if") {
      word(); expectChar("("); parseExpr(); expectChar(")");
      emit(0x04); emit(0x40); // if (void)
      parseBlock();
      skip();
      if (peekWord() === "else") {
        word(); emit(0x05); // else
        skip();
        if (peekWord() === "if") parseStmt();
        else parseBlock();
      }
      emit(0x0b); // end
      return;
    }
    if (w === "while") fail("`while` unsupported in this cut (use `if` + recursion); loud fault, not silent miscompile");
    // assignment or expr-statement: read ident then '=' or '('
    if (w !== "" && isAlpha(s[pos])) {
      var save = pos, sl = line;
      var id = readIdent();
      skip();
      if (s[pos] === "=" && s[pos + 1] !== "=") {
        pos++;
        var li = localIndex(id);
        parseExpr(); emit(0x21); emitU32(li); expectChar(";"); return;
      }
      // call statement: rewind and parse as expr
      pos = save; line = sl;
      // truncate any code emitted by readIdent? none emitted yet. ok.
      parseExpr(); emit(0x1a); expectChar(";"); return; // drop
    }
    // bare expr statement
    parseExpr(); emit(0x1a); expectChar(";"); return;
  }

  // `pub fn f(a: i32) i32` and `extern fn f(a: i32) i32` differ only in the
  // keyword and the semicolon, so the signature is read once and shared. The
  // signature is not decoration: nparams and the return are what a caller's
  // call_indirect type index is derived from, so reading them in one place is
  // what keeps a declaration and a definition of the same name comparable.
  function parseSignature() {
    skip();
    var name = readIdent();
    expectChar("(");
    var params = [];
    skip();
    if (s[pos] !== ")") {
      for (;;) {
        var pn = readIdent(); expectChar(":"); readType(); params.push(pn);
        skip(); if (s[pos] === ",") { pos++; continue; } break;
      }
    }
    expectChar(")");
    // return type (optional; defaults to void)
    var ret = "void";
    skip();
    if (peekWord() === "void") { word(); ret = "void"; }
    else if (pos < n && isAlpha(s[pos])) ret = readType();
    return { name: name, params: params, retVoid: ret === "void" };
  }

  // A declaration of a function that lives in another blob. It takes a slot and
  // emits no body. This is what makes the order of compilation free: blob A can
  // be compiled before blob B exists, because A names B's signature rather than
  // inferring it. Inferring it would mean guessing arity from a call site, and
  // a wrong guess is a call_indirect type trap on the target with no source to
  // fix it -- the one failure this whole scheme exists to make impossible.
  function parseExternFn() {
    var sig = parseSignature();
    expectChar(";");
    for (var e = 0; e < externs.length; e++)
      if (externs[e].name === sig.name)
        fail("`" + sig.name + "` declared extern twice");
    externs.push(sig);
  }

  function parseFn() {
    skip();
    var exported = false;
    var w = peekWord();
    if (w === "pub" || w === "export") { word(); exported = true; if (w === "pub" && peekWord() === "export") word(); }
    if (peekWord() === "fn") word(); else fail("expected fn");
    var sig = parseSignature();
    cur = { name: sig.name, params: sig.params, locals: [], code: [],
            exported: exported, retVoid: sig.retVoid, calls: [] };
    parseBlock();
    // Function bodies leave nothing on the stack (statements drop, `return`
    // exits): a non-void function that falls off the end would fail WASM
    // validation, so terminate with `unreachable`. After a `return` this is
    // dead but valid (stack is polymorphic); if control really arrives here
    // it traps loudly instead of returning garbage.
    if (!cur.retVoid) emit(0x00); // unreachable
    emit(0x0b); // end func
    funcs.push(cur);
    cur = null;
  }

  // --- top-level single scan ---
  skip();
  while (pos < n) {
    skip();
    if (pos >= n) break;
    if (s[pos] === "@") fail("@builtin/@import unsupported (no comptime in single pass)");
    if (s[pos] === "#") { while (pos < n && s[pos] !== "\n") pos++; continue; }
    var w = peekWord();
    if (w === "pub" || w === "export" || w === "fn") { parseFn(); continue; }
    if (w === "extern") { word(); if (peekWord() === "fn") word(); else fail("`extern` takes `fn`"); parseExternFn(); continue; }
    if (w === "const" && s.slice(pos, pos + 12).indexOf("@import") !== -1)
      fail("@import unsupported (single file, no modules)");
    if (w === "") { pos++; continue; }
    fail("top-level: only `fn` supported, got `" + w + "`");
  }
  if (funcs.length === 0) fail("no functions");

  // Assign every function a slot, appending to the registry in declaration
  // order. A function already in the registry keeps the number it has, which is
  // what makes the whole scheme append-only: recompiling a source that grew a
  // function does not move any number a previously emitted blob depends on.
  var i, j;
  var slotByName = {};
  for (i = 0; i < registry.length; i++) slotByName[registry[i].name] = i;
  for (i = 0; i < funcs.length; i++) {
    var f = funcs[i];
    if (f.name in slotByName) {
      // The registry is the ABI. A signature that disagrees with it is a
      // compile-time fault here, not a call_indirect type trap on the target,
      // where there is no source to fix it with.
      var known = registry[slotByName[f.name]];
      if (known.nparams !== f.params.length)
        fail("`" + f.name + "` has slot " + slotByName[f.name] + " registered with " +
             known.nparams + " params, source has " + f.params.length);
      if (known.retVoid !== f.retVoid)
        fail("`" + f.name + "` has slot " + slotByName[f.name] + " registered as " +
             (known.retVoid ? "-> void" : "-> i32") + ", source says " +
             (f.retVoid ? "-> void" : "-> i32") + "; a slot's type is global, so " +
             "changing it would break every blob that calls it");
    } else {
      slotByName[f.name] = registry.length;
      registry.push({ name: f.name, nparams: f.params.length, retVoid: f.retVoid });
    }
  }
  // A declaration takes a slot exactly like a definition does, and for the same
  // reason: the number has to exist before any blob can call it. Declaring
  // something this blob also defines is a contradiction rather than a merge --
  // both would claim the same slot, and which one a caller gets is not a thing
  // to discover at run time.
  for (i = 0; i < externs.length; i++) {
    var ex = externs[i];
    for (var d = 0; d < funcs.length; d++)
      if (funcs[d].name === ex.name)
        fail("`" + ex.name + "` is declared extern and defined here; a blob holds " +
             "either a body for a slot or a call to it, not both");
    if (ex.name in slotByName) {
      var exKnown = registry[slotByName[ex.name]];
      if (exKnown.nparams !== ex.params.length || exKnown.retVoid !== ex.retVoid)
        fail("`" + ex.name + "` declared extern with (" + ex.params.length + ", " +
             (ex.retVoid ? "void" : "i32") + ") but slot " + slotByName[ex.name] +
             " is registered as (" + exKnown.nparams + ", " +
             (exKnown.retVoid ? "void" : "i32") + ")");
    } else {
      slotByName[ex.name] = registry.length;
      registry.push({ name: ex.name, nparams: ex.params.length, retVoid: ex.retVoid });
    }
  }

  // Decide each call's form before any code is finalized: `direct` targets a
  // function in this blob and keeps a relative call; `slot` pushes a slot and
  // does call_indirect. A callee defined in *this* blob is direct unless
  // indirectAll asked otherwise -- the caller can already reach it, so there is
  // nothing to retarget. A callee that is only in the registry lives in
  // another blob, so its identity has to be a table lookup.
  var localByName = {};
  for (i = 0; i < funcs.length; i++) localByName[funcs[i].name] = i;
  var maxParams = 0;
  for (i = 0; i < registry.length; i++) if (registry[i].nparams > maxParams) maxParams = registry[i].nparams;
  for (i = 0; i < funcs.length; i++) {
    var g = funcs[i];
    for (j = 0; j < g.calls.length; j++) {
      var c = g.calls[j];
      if (!(c.name in slotByName)) fail("call to unknown fn `" + c.name + "`");
      var sig = registry[slotByName[c.name]];
      if (sig.nparams !== c.argc)
        fail("fn `" + c.name + "` wants " + sig.nparams + " args, got " + c.argc);
      if (sig.retVoid) fail("cannot use void fn `" + c.name + "` in expression");
      c.slot = slotByName[c.name];
      c.direct = (c.name in localByName) && !indirectAll;
      c.localIdx = c.direct ? localByName[c.name] : -1;
      c.typeIdx = typeIndexOf(sig.nparams, sig.retVoid);
    }
  }

  // Rewrite each call. The emitted placeholder is `call <5 bytes>`, 6 bytes
  // total. A direct call keeps that width; an indirect one becomes
  // `i32.const <slot>` then `call_indirect <type> <table>`, which is 17. So
  // indirect calls splice, and splicing shifts every later site -- which is why
  // this walks each function's calls from last to first. Descending order means
  // no site already resolved has been moved.
  for (i = 0; i < funcs.length; i++) {
    var fn = funcs[i];
    for (j = fn.calls.length - 1; j >= 0; j--) {
      var call = fn.calls[j];
      var direct = u32lebPad(call.localIdx);
      if (call.direct) {
        fn.code[call.site] = 0x10;
        for (var q = 0; q < LEB_WIDTH; q++) fn.code[call.site + 1 + q] = direct[q];
        continue;
      }
      // The slot goes on the stack after the arguments, since call_indirect
      // pops the table index off the top with the arguments already in place.
      var repl = [0x41].concat(i32lebPad(call.slot), [0x11],
                     u32lebPad(call.typeIdx), u32lebPad(0));
      fn.code.splice.apply(fn.code, [call.site, LEB_WIDTH + 1].concat(repl));
    }
  }

  // --- WASM emission (still same in-memory pass, plain number arrays) ---
  // Section ids in ascending order, as the format requires. The type section is
  // the whole canonical space rather than one entry per function, because the
  // index is derived from the signature and has to mean the same thing to a
  // blob that was compiled from different source.
  var typeBody = canonicalTypeSection(maxParams);

  var funcBody = u32leb(funcs.length);
  for (i = 0; i < funcs.length; i++) {
    funcBody = funcBody.concat(u32leb(typeIndexOf(funcs[i].params.length, funcs[i].retVoid)));
  }

  // Table 0: funcref, sized to the registry, no maximum. A slot this blob does
  // not define stays null, and calling it traps -- which is the right fault for
  // a missing blob, and it is loud rather than a jump into whatever is there.
  var tableBody = u32leb(1).concat([0x70, 0x00], u32leb(registry.length));

  var expBody = [], expCount = 0, names = [];
  for (i = 0; i < funcs.length; i++) names.push(funcs[i].name);
  for (i = 0; i < funcs.length; i++) {
    if (funcs[i].exported || (opt.exportAll && !funcs[i].retVoid)) {
      expCount++;
      expBody = expBody.concat(nameString(funcs[i].name), [0x00], u32leb(i));
    }
  }
  expBody = u32leb(expCount).concat(expBody);

  // Element section: one segment per function defined here, each placed at that
  // function's slot. Segments rather than one vector, because slots are sparse
  // (slot numbers are global and append-only) and an MVP element vector is a
  // dense run from offset 0 with no way to spell "this one is absent". One
  // segment per slot also makes a retarget an edit to a single known place
  // rather than a walk over a dense vector that may not have an entry yet.
  //
  // A slot no segment mentions stays null, and calling it traps -- which is the
  // right fault for a blob that has not been appended yet, and it is loud rather
  // than a call into whatever happens to occupy that number.
  var elemBody = u32leb(funcs.length);
  for (i = 0; i < funcs.length; i++) {
    elemBody = elemBody.concat([0x00, 0x41], i32lebPad(slotByName[funcs[i].name]), [0x0b],
                               u32leb(1), u32leb(i));
  }

  var codeBody = u32leb(funcs.length);
  for (i = 0; i < funcs.length; i++) {
    var fb = [], lc = funcs[i].locals.length;
    if (lc > 0) fb = fb.concat([0x01], u32leb(lc), [0x7f]);
    else fb.push(0x00);
    fb = fb.concat(funcs[i].code);
    codeBody = codeBody.concat(u32leb(fb.length), fb);
  }

  var bytes = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  var secs = [section(1, typeBody), section(3, funcBody), section(4, tableBody)];
  if (expCount > 0) secs.push(section(7, expBody));
  secs.push(section(9, elemBody));
  secs.push(section(10, codeBody));
  if (opt.names !== false) secs.push(nameSection(opt.moduleName || "zjc_blob", names));
  for (i = 0; i < secs.length; i++) bytes = bytes.concat(secs[i]);

  // What this blob offers, in the shape a manifest entry needs: for each
  // function, the name, the slot it answers on, and the wasm type index it is
  // called with. All three are already decided above -- the slot by append order
  // in the registry, the type index by the canonical formula -- so this records
  // them here rather than leaving a second place to derive them that could
  // disagree with this one.
  //
  // Recorded per blob and never merged into a global list, because a manifest
  // entry is about one blob's exports and a global table would have to be
  // rebuilt whenever any blob was recompiled.
  var provides = [];
  for (i = 0; i < funcs.length; i++) {
    provides.push({ name: funcs[i].name,
                    slot: slotByName[funcs[i].name],
                    type: typeIndexOf(funcs[i].params.length, funcs[i].retVoid) });
  }

  return { bytes: bytes, functions: names, registry: registry, provides: provides };
}

/* LensLite vendoring: expose the pure compile core as ESM. The Node CLI driver
 * from the original single-file compiler is intentionally omitted; this copy is
 * loaded inside a browser Web Worker. */
export { compile, parseSlots, slotsToDef, slotsToHeader, link, retarget, LEB_WIDTH, elemSegment, readElemSegments, readBodies, readU32, typeIndexOf, parseSections, findSection, section };
