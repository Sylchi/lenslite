/**
 * Shell -> JavaScript transpiler.
 *
 * The interpreter (interp.ms) walks the AST every time a construct executes.
 * This module lowers the static parts of that AST (lists, branches, loops,
 * case, functions, subshells, groups) into plain JavaScript control flow, so
 * V8 executes them directly. Words are still kept raw and expanded by the
 * runtime at execution time; commands that cannot be lowered (pipelines,
 * coprocs, select) are handed back to the interpreter through execNode().
 *
 * Output is an ES module exporting `main(sh, ctx)`. A generation can be run
 * in-process (`runCompiled`) or written out and executed directly.
 */

import { parse } from './parser.js';

const q = (s) => JSON.stringify(s);

class Gen {
  constructor() {
    this.lines = [];
    this.depth = 0;
    this.id = 0;
    this.nodes = [];
  }

  tmp(prefix = 'v') { return `__${prefix}${this.id++}`; }

  emit(line) {
    this.lines.push('  '.repeat(this.depth) + line);
  }

  indent(fn) {
    this.depth++;
    try { fn(); } finally { this.depth--; }
  }

  /** Intern an AST fragment as a module-level constant. */
  nodeRef(value) {
    const i = this.nodes.length;
    this.nodes.push(value);
    return `__N[${i}]`;
  }

  genMain(ast) {
    const s = this.tmp('s');
    this.emit('export async function main(sh, ctx) {');
    this.indent(() => {
      this.emit('const __flags = {};');
      this.emit(`let ${s} = 0;`);
      this.genList(ast.body, 'ctx', '__flags', s);
      this.emit(`return ${s};`);
    });
    this.emit('}');
  }

  /**
   * Emit a list. Statement status lands in `status`; each statement updates
   * `$?` and honours `set -e`, matching Shell.execList.
   */
  genList(list, ctx, flags, status) {
    this.emit(`${status} = 0;`);
    if (!list || !list.items) return;
    for (const item of list.items) {
      if (item.background) {
        const ast = this.nodeRef(item.node);
        this.emit(`${status} = sh.startBackground(${ast}, ${ctx});`);
        this.emit(`await sh.cBackground(${status}, ${ctx}, ${flags});`);
      } else {
        this.genNode(item.node, ctx, flags, status);
        this.emit(`${status} = await sh.cEnd(${status}, ${ctx}, ${flags});`);
      }
    }
  }

  genNode(node, ctx, flags, status) {
    if (!node) { this.emit(`${status} = 0;`); return; }
    if (node.redirects && node.redirects.length &&
        (node.type === 'If' || node.type === 'While' || node.type === 'For' ||
         node.type === 'ArithFor' || node.type === 'Case')) {
      const bare = { ...node, redirects: [] };
      return this.genRedirected(bare, node.redirects, ctx, flags, status);
    }
    switch (node.type) {
      case 'Script':
        return this.genList(node.body, ctx, flags, status);
      case 'List':
        return this.genList(node, ctx, flags, status);
      case 'AndOr':
        return this.genAndOr(node, ctx, flags, status);
      case 'Simple':
        return this.genSimple(node, ctx, flags, status);
      case 'If':
        return this.genIf(node, ctx, flags, status);
      case 'While':
        return this.genWhile(node, ctx, flags, status);
      case 'For':
        return this.genFor(node, ctx, flags, status);
      case 'ArithFor':
        return this.genArithFor(node, ctx, flags, status);
      case 'Case':
        return this.genCase(node, ctx, flags, status);
      case 'Group':
        return this.genGroup(node, ctx, flags, status);
      case 'Subshell':
        return this.genSubshell(node, ctx, flags, status);
      case 'Function':
        return this.genFunction(node, ctx, flags, status);
      case 'Arith':
        if (!node.redirects || !node.redirects.length) {
          this.emit(`${status} = sh.cArithCommand(${q(node.text)}, ${flags});`);
          return;
        }
        break;
      case 'Cond':
        if (!node.redirects || !node.redirects.length) {
          this.emit(`${status} = await sh.cCond(${this.nodeRef(node.tokens)}, ${ctx}, ${flags});`);
          return;
        }
        break;
      default:
        break;
    }
    // Pipelines, coprocs, select, redirected arithmetic/conditions: keep the
    // existing interpreter path for these rare or inherently subprocess-y
    // constructs.
    const ast = this.nodeRef(node);
    this.emit(`${status} = await sh.execNode(${ast}, ${ctx}, ${flags});`);
  }

  genAndOr(node, ctx, flags, status) {
    const sup = this.tmp('sup');
    this.emit(`const ${sup} = sh.cSuppress(${flags});`);
    this.genNode(node.first, ctx, sup, status);
    if (!node.rest.length) {
      this.emit('sh.errexitEligible = true;');
      return;
    }
    const last = this.tmp('last');
    this.emit(`let ${last} = -1;`);
    for (let i = 0; i < node.rest.length; i++) {
      const { op, pipeline } = node.rest[i];
      this.emit(`if (${op === '&&' ? `${status} === 0` : `${status} !== 0`}) {`);
      this.indent(() => {
        this.genNode(pipeline, ctx, sup, status);
        this.emit(`${last} = ${i};`);
      });
      this.emit('}');
    }
    this.emit(`sh.errexitEligible = ${last} === ${node.rest.length - 1};`);
  }

  /** Fast paths for bare assignments; fall back to execSimple otherwise. */
  genSimple(node, ctx, flags, status) {
    if (node.words.length === 0 && node.assignments.length === 1 &&
        (!node.redirects || node.redirects.length === 0)) {
      const raw = node.assignments[0];
      const eq = raw.indexOf('=');
      const name = raw.slice(0, eq);
      const value = raw.slice(eq + 1);
      if (eq > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        // name=$((expr)) with no substitutions in expr.
        if (value.length > 5 && value.startsWith('$((') && value.endsWith('))')) {
          const expr = value.slice(3, -2);
          if (!/[\\$`"']/.test(expr)) {
            this.emit(`${status} = sh.cArithAssign(${q(name)}, ${q(expr)});`);
            return;
          }
        }
        // name=literal with nothing that needs expansion.
        if (/^[A-Za-z0-9_.,:/@%+\-]*$/.test(value)) {
          this.emit(`${status} = await sh.cAssignLiteral(${q(name)}, ${q(value)}, ${flags});`);
          return;
        }
      }
    }
    const ast = this.nodeRef(node);
    this.emit(`${status} = await sh.execSimple(${ast}, ${ctx}, ${flags});`);
  }

  genIf(node, ctx, flags, status) {
    const sup = this.tmp('sup');
    const matched = this.tmp('matched');
    this.emit(`const ${sup} = sh.cSuppress(${flags});`);
    this.emit(`let ${matched} = false;`);
    this.emit(`${status} = 0;`);
    for (const clause of node.clauses) {
      const c = this.tmp('c');
      this.emit(`if (!${matched}) {`);
      this.indent(() => {
        this.emit(`let ${c} = 0;`);
        this.genList(clause.cond, ctx, sup, c);
        this.emit(`if (${c} === 0) {`);
        this.indent(() => {
          this.emit(`${matched} = true;`);
          this.genList(clause.body, ctx, flags, status);
        });
        this.emit('}');
      });
      this.emit('}');
    }
    if (node.elseBody) {
      this.emit(`if (!${matched}) {`);
      this.indent(() => this.genList(node.elseBody, ctx, flags, status));
      this.emit('}');
    }
  }

  genWhile(node, ctx, flags, status) {
    const sup = this.tmp('sup');
    this.emit(`const ${sup} = sh.cSuppress(${flags});`);
    this.emit(`${status} = 0;`);
    this.emit('for (;;) {');
    this.indent(() => {
      const c = this.tmp('c');
      this.emit(`let ${c} = 0;`);
      this.genList(node.cond, ctx, sup, c);
      this.emit(node.until ? `if (${c} === 0) break;` : `if (${c} !== 0) break;`);
      this.genLoopBody(node.body, ctx, flags, status, false);
    });
    this.emit('}');
  }

  genFor(node, ctx, flags, status) {
    if (node.select) {
      const ast = this.nodeRef(node);
      this.emit(`${status} = await sh.execNode(${ast}, ${ctx}, ${flags});`);
      return;
    }
    const items = this.tmp('items');
    const it = this.tmp('it');
    this.emit(`const ${items} = ${node.words === null
      ? 'sh.pos.slice()'
      : `await sh.cExpandWords(${q(node.words)})`};`);
    this.emit(`${status} = 0;`);
    this.emit(`for (const ${it} of ${items}) {`);
    this.indent(() => {
      this.emit(`sh.setVar(${q(node.name)}, ${it});`);
      this.genLoopBody(node.body, ctx, flags, status, false);
    });
    this.emit('}');
  }

  genArithFor(node, ctx, flags, status) {
    const parts = this.tmp('parts');
    this.emit(`const ${parts} = sh.arithForParts(${q(node.text)});`);
    this.emit(`if (${parts}[0]) sh.evalArithText(${parts}[0]);`);
    this.emit(`${status} = 0;`);
    const guard = this.tmp('g');
    this.emit(`for (let ${guard} = 0; ${guard} < 10000000; ${guard}++) {`);
    this.indent(() => {
      this.emit(`if (${parts}[1] && !sh.evalArithText(${parts}[1])) break;`);
      this.genLoopBody(node.body, ctx, flags, status, true);
      this.emit(`if (${parts}[2]) sh.evalArithText(${parts}[2]);`);
    });
    this.emit('}');
  }

  /**
   * Wrap a loop body so `break`/`continue` builtins behave like bash.
   * `deferStep` keeps an arithmetic-for step expression running after a
   * `continue` (bash evaluates the update clause on continue).
   */
  genLoopBody(body, ctx, flags, status, deferStep) {
    const e = this.tmp('e');
    this.emit('try {');
    this.indent(() => this.genList(body, ctx, flags, status));
    this.emit(`} catch (${e}) {`);
    this.indent(() => {
      this.emit(`if (${e} instanceof ShellBreak) {`);
      this.indent(() => {
        this.emit(`if (${e}.levels > 1) { ${e}.levels--; throw ${e}; }`);
        this.emit('break;');
      });
      this.emit('}');
      this.emit(`if (${e} instanceof ShellContinue) {`);
      this.indent(() => {
        this.emit(`if (${e}.levels > 1) { ${e}.levels--; throw ${e}; }`);
        if (!deferStep) this.emit('continue;');
      });
      this.emit('} else {');
      this.indent(() => this.emit(`throw ${e};`));
      this.emit('}');
    });
    this.emit('}');
  }

  genCase(node, ctx, flags, status) {
    const subj = this.tmp('subj');
    const done = this.tmp('done');
    const run = this.tmp('run');
    this.emit(`const ${subj} = await sh.cExpandOne(${q(node.subject)});`);
    this.emit(`let ${done} = false;`);
    this.emit(`let ${run} = false;`);
    this.emit(`${status} = 0;`);
    for (const item of node.items) {
      const matched = this.tmp('m');
      this.emit(`if (!${done}) {`);
      this.indent(() => {
        this.emit(`let ${matched} = ${run};`);
        if (item.patterns.length) {
          this.emit(`if (!${matched}) ${matched} = await sh.cCaseMatch(${q(item.patterns)}, ${subj});`);
        }
        this.emit(`if (${matched}) {`);
        this.indent(() => {
          this.genList(item.body, ctx, flags, status);
          this.emit(`${run} = ${item.term === ';&'};`);
          if (item.term === ';;') this.emit(`${done} = true;`);
        });
        this.emit('} else {');
        this.indent(() => this.emit(`${run} = false;`));
        this.emit('}');
      });
      this.emit('}');
    }
  }

  genRedirected(node, redirects, ctx, flags, status) {
    const c = this.tmp('c');
    const s = this.tmp('s');
    this.emit(`${status} = await sh.withRedirects(${this.nodeRef(redirects)}, ${ctx}, async (${c}) => {`);
    this.indent(() => {
      this.emit(`let ${s} = 0;`);
      this.genNode(node, c, flags, s);
      this.emit(`return ${s};`);
    });
    this.emit('});');
  }

  genGroup(node, ctx, flags, status) {
    if (!node.redirects || !node.redirects.length) {
      this.genList(node.body, ctx, flags, status);
      return;
    }
    const c = this.tmp('c');
    const s = this.tmp('s');
    this.emit(`${status} = await sh.withRedirects(${this.nodeRef(node.redirects)}, ${ctx}, async (${c}) => {`);
    this.indent(() => {
      this.emit(`let ${s} = 0;`);
      this.genList(node.body, c, flags, s);
      this.emit(`return ${s};`);
    });
    this.emit('});');
  }

  genSubshell(node, ctx, flags, status) {
    const c = this.tmp('c');
    const s = this.tmp('s');
    this.emit(`${status} = await sh.cSubshell(${this.nodeRef(node.redirects || [])}, ${ctx}, async (sh, ${c}) => {`);
    this.indent(() => {
      this.emit(`let ${s} = 0;`);
      this.genList(node.body, c, flags, s);
      this.emit(`return ${s};`);
    });
    this.emit('});');
  }

  genFunction(node, ctx, flags, status) {
    this.emit(`sh.cDefineFunction(${q(node.name)}, async (sh, __argv, __ctx, __flags) => {`);
    this.indent(() => {
      const s = this.tmp('s');
      this.emit(`let ${s} = 0;`);
      this.genNode(node.body, '__ctx', '__flags', s);
      this.emit(`return ${s};`);
    });
    this.emit('});');
    this.emit(`${status} = 0;`);
  }
}

/**
 * Compile shell source to a JavaScript module.
 * @param {string} source
 * @param {{file?: string, runtimeUrl?: string}} [opts]
 * @returns {string}
 */
export function transpile(source, opts = {}) {
  const file = opts.file || '<input>';
  const ast = parse(source, file);
  const gen = new Gen();
  gen.genMain(ast);
  const runtimeUrl = opts.runtimeUrl || new URL('./interp.ms', import.meta.url).href;
  const out = [
    `// Generated by msr sh --compile from ${file}`,
    `import { Shell, ShellBreak, ShellContinue } from ${q(runtimeUrl)};`,
    `import { pathToFileURL } from '../platform/url.js';`,
    `const __N = ${JSON.stringify(gen.nodes)};`,
    '',
    ...gen.lines,
    '',
    `const __self = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;`,
    'if (__self) {',
    `  const __sh = new Shell({ argv0: process.argv[1], args: process.argv.slice(2) });`,
    '  process.exitCode = await __sh.runCompiled(main);',
    '}',
    '',
  ];
  return out.join('\n');
}
