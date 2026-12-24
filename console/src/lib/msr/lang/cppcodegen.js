
/**
 * The shell of the shared code generator: the {@link GenBase} class itself,
 * the backend factory {@link createGenerate}, and the concern mixins from
 * lib/lang/cppgen/ attached to the prototype below.
 *
 * Every free helper symbol lives in lib/lang/cppgen/shared.js and is
 * re-exported from here, so imports of this path keep working unchanged.
 */

import { debug } from '../debug.js';
import { moduleFromCodegen } from '../link/module.js';
import {
  PAGE,
  align,
  CompileError,
  DataPool,
  mangle,
  buildFunctionTable,
} from './cppgen/shared.js';
import { GenBaseOverloads } from './cppgen/genbase-overloads.js';
import { GenBaseTypes } from './cppgen/genbase-types.js';
import { GenBaseFold } from './cppgen/genbase-fold.js';
import { GenBaseClasses } from './cppgen/genbase-classes.js';
import { GenBaseStatements } from './cppgen/genbase-statements.js';
import { GenBaseExpressions } from './cppgen/genbase-expressions.js';

export * from './cppgen/shared.js';

export function createGenerate(Gen) {
  function generate(program, opts = {}) {
  const base = opts.base ?? 0x401000;
  // Relocatable mode emits symbols and relocations instead of a finalized
  // text/data pair. The link stage is then the only place that assigns
  // virtual addresses.
  const relocatable = opts.relocatable === true;
  // Strict mode is the default: a construct the backend cannot lower is a
  // compile error, never a silent zero/stub. `permissive: true` restores the
  // old best-effort behavior for tree-scale experimentation.
  const strict = opts.strict !== false;
  /** @type {((msg: string) => void) | null} */
  const report = typeof opts.progress === 'function' ? opts.progress
    : opts.progress ? (msg) => process.stderr.write(`  ${msg}\n`) : null;

  const { fns, retTypes, fnGroups } = buildFunctionTable(program);

  let entryName = opts.entryName || 'main';
  let entryGroup = fnGroups.get(mangle(entryName));
  let entry = entryGroup
    ? entryGroup.candidates.find((f) => !(f.templateParams && f.templateParams.length))
    : null;
  if (!entry) {
    // Look for a function named 'main' (free function or static method)
    entry = program.functions.find((f) => f.kind === 'function' && f.name === 'main' && !(f.templateParams && f.templateParams.length));
    if (entry) entryName = entry.name;
  }
  if (!entry) {
    entry = program.functions.find((f) => f.kind === 'function' && !(f.templateParams && f.templateParams.length));
    if (!entry) throw new CompileError('no functions found: nothing to build');
    entryName = entry.name;
  } else {
    entryName = entry.name;
  }

  // Pass 1 measures text length so data addresses can be computed; pass 2
  // emits the real thing. Instruction count is identical between passes.
  //
  // In permissive C++ mode calls can still reference labels that no function
  // emits (a member of an uninstantiated class template, an unresolved
  // extern). Rather than failing the whole translation unit, synthesize a
  // returning stub for every still-missing label and re-measure. The stub set
  // reaches a fixpoint because adding stubs never introduces new calls.
  const pool = new DataPool();
  const fnSpecializations = new Map();
  // Shared by both passes so lambda labels stay unique.
  const lambdaState = { seq: 0 };
  const labelStubs = [];
  let probe = null;
  const tCodegen = Date.now();
  for (let iter = 0; ; iter++) {
    pool.reset();
    if (report) report(`codegen pass ${iter + 1}: measuring`);
    probe = new Gen({ base, dataVaddr: base, fns, retTypes, fnGroups, entryName, entry, pool, report, strict, fnSpecializations, lambdaState, uefi: !!opts.uefi });
    probe.run(program);
    const missing = new Set();
    for (const f of probe.a.fixups) {
      if (!f.label) continue; // numeric-address fixups carry `.address`
      if (!probe.a.labels.has(f.label)) missing.add(f.label);
    }
    if (missing.size === 0) break;
    if (!program || program.lang !== 'cpp' || strict || iter >= 8) {
      throw new CompileError(`undefined label ${[...missing][0]}`);
    }
    for (const label of missing) {
      const existing = fns.get(label);
      // Concrete functions are always emitted; an entry that exists but left
      // the label undefined is an uninstantiated template or a synthetic
      // placeholder. Replace it with a returning stub so direct references
      // resolve instead of failing the whole translation unit.
      if (existing && debug('DEBUG_LABELS')) {
        console.error('LABEL EXISTS BUT UNEMITTED', label, {
          owner: existing.owner, name: existing.name, synthetic: existing.synthetic,
          tpl: existing.templateParams, hasBody: !!existing.body, kind: existing.kind,
        });
      }
      const stub = {
        kind: 'function',
        name: label,
        symbol: label,
        params: [],
        retType: 'int',
        body: { kind: 'block', body: [{ kind: 'return', value: { kind: 'num', value: 0 } }] },
        mods: [],
        isLabelStub: true,
      };
      fns.set(label, stub);
      retTypes.set(label, 'int');
      labelStubs.push({ name: label, reason: 'unresolved symbol' });
    }
  }
  const textLen = probe.a.bytes ? probe.a.bytes.length : probe.a.words.length * 4;
  // In relocatable mode data addresses are placeholders (relative references
  // become relocations), so both passes share the text base and instruction
  // lengths stay identical.
  const dataVaddr = relocatable ? base : base + align(textLen, PAGE);
  pool.freeze();

  if (report) {
    report(`codegen: ${labelStubs.length} unresolved labels, ` +
      `${textLen} bytes measured in ${Date.now() - tCodegen} ms`);
  }
  const real = new Gen({ base, dataVaddr, fns, retTypes, fnGroups, entryName, entry, pool, report, strict, fnSpecializations, lambdaState, uefi: !!opts.uefi });
  real.run(program);

  const dataBuffer = pool.toBuffer();
  real.applyVtablePatches(dataBuffer, { relocatable });

  const dataRelocations = (real.vtablePatches || []).map((patch) => ({
    section: 'data',
    offset: patch.offset,
    type: 'abs64',
    symbol: patch.symbol,
    addend: 0,
  }));

  /** @type {Map<string, 'local'|'global'>} */
  const functionBindings = new Map();
  for (const [label, node] of real.fns) {
    const internal =
      !node.owner && Array.isArray(node.mods) && node.mods.includes('static');
    functionBindings.set(label, internal ? 'local' : 'global');
  }
  const bindingForLabel = (label) => functionBindings.get(label) ||
    (label.startsWith('__') ? 'global' : 'local');

  const dataSymbols = (real.globalOrder || []).map((g) => ({
    name: g.name,
    section: 'data',
    offset: g.off,
    size: 8,
    binding: g.decl &&
      (g.decl.isStatic || (Array.isArray(g.decl.mods) && g.decl.mods.includes('static')))
      ? 'local' : 'global',
    type: 'object',
  }));

  const module = relocatable
    ? moduleFromCodegen({
      name: program.name || 'module',
      arch: real.a.bytes ? 'x86_64' : 'aarch64',
      asm: real.a,
      data: dataBuffer,
      dataBase: dataVaddr,
      dataSymbols,
      dataRelocations,
      labelsAreBytes: !!real.a.bytes,
      entry: '__start',
      heap: real.heapBytes > 0
        ? { metaOff: real.heapMetaOff, bytes: real.heapBytes }
        : null,
      bindingForLabel,
    })
    : null;

  if (debug('DEBUG_LABELS')) {
    const missing = new Set();
    for (const f of real.a.fixups) {
      if (f.label && !real.a.labels.has(f.label)) missing.add(f.label);
    }
    for (const m of missing) {
      const hit = real.fns.get(m);
      console.error('MISSING', m, hit ? {
        owner: hit.owner, name: hit.name, synthetic: hit.synthetic,
        tpl: hit.templateParams, hasBody: !!hit.body, inst: hit.isInstantiation,
      } : [...real.fns.keys()].filter((k) => k.includes(m)));
    }
  }

  return {
    text: relocatable ? real.a.toBuffer() : real.a.finalize(),
    data: dataBuffer,
    entryOffset: real.a.bytes ? real.startOffset : real.startOffset * 4,  // byte offset
    dataVaddr,
    textLen,
    entryName,
    functions: [...fns.keys()],
    labels: debug('SYMBOL_MAP') ? real.a.labels : null,
    labelsAreBytes: !!real.a.bytes,
    stubbed: [...real.stubbed, ...labelStubs],
    strings: pool.strings.size,
    dataSize: pool.size,
    // Bump-heap arena (nulled out when disabled via MSR_ARENA=0): the ELF
    // writer patches {bump,end} at heapMetaOff inside .data and extends the
    // data segment's p_memsz by heapBytes.
    heap: real.heapBytes > 0
      ? { metaOff: real.heapMetaOff, bytes: real.heapBytes }
      : null,
    // Base-relocation records for PE targets: byte offsets of absolute
    // 64-bit words in .text and .data (vtables). ELF ignores them.
    textRelocs: real.a.relocs || [],
    dataRelocs: (real.vtablePatches || []).map((p) => p.offset),
    relocModule: module,
  };
}
  return generate;
}

/**
 * Architecture-independent code-generation helpers.
 *
 * These methods manipulate the shared AST/type model, the assembler facade
 * (`this.a`), and the backend's encoder namespace (`this.enc`). Both backends
 * expose the same encoder function names with identical signatures, so
 * lowering that is structurally the same can live here even though the
 * emitted instructions differ per architecture. Instruction selection that is
 * genuinely architecture-specific stays in the per-architecture Gen subclass.
 *
 * ISA details are reached only through per-backend hook methods, documented
 * at each call site; every subclass must implement:
 * - `sturLocal(rt, slot)` / `ldLocal(rt, slot)` — local frame slot access,
 *   including each architecture's deep-frame fallback.
 * - `emitIndirectCall(reg)` — branch to an address held in a register
 *   (`callReg` on x86-64, `blr` on AArch64).
 * - `framePatchAt()` / `patchFrameSize(at, frame)` — reserve and rewrite the
 *   function-prologue frame adjustment once the body's local count is final
 *   (x86-64 patches a `sub rsp, imm32`; AArch64 chunks 4-KB subtractions for
 *   frames above its 12-bit immediate).
 * Conditional codes read as `this.enc.COND.*` because the comparisons
 * themselves are per-architecture values.
 */
export class GenBase {

}

Object.assign(GenBase.prototype, GenBaseOverloads, GenBaseTypes, GenBaseFold, GenBaseClasses, GenBaseStatements, GenBaseExpressions);