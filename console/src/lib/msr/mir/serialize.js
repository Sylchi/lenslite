/**
 * MIR serialization.
 *
 * Two interchangeable forms:
 *   - JSON (`.mir.json`): the stable, versioned interchange form used by tools
 *     and tests. It is a plain object tree, so it needs no parser dependency.
 *   - Text (`.mir`): a human-readable dump for debugging and code review. The
 *     text form is not parsed back yet; JSON is the round-trip format.
 */

import { MIR_FORMAT, MIR_VERSION } from './ir.js';
import { typeName } from './types.js';

/**
 * Serialize a module to versioned JSON.
 * @param {any} module
 * @returns {string}
 */
export function serializeModule(module) {
  if (!module || module.kind !== 'MIRModule') {
    throw new Error('MIR: serializeModule expects a MIRModule');
  }
  return JSON.stringify({
    format: MIR_FORMAT,
    version: MIR_VERSION,
    module,
  }, null, 2) + '\n';
}

/**
 * Parse a module from JSON (string, Buffer or already-decoded object). Accepts
 * both the versioned envelope and a bare module object, so hand-written test
 * fixtures stay readable.
 * @param {string|Buffer|any} input
 * @returns {any}
 */
export function deserializeModule(input) {
  let obj = input;
  if (typeof input === 'string' || (input && input.constructor === Uint8Array)) {
    obj = JSON.parse(String(input));
  }
  if (!obj || typeof obj !== 'object') {
    throw new Error('MIR: cannot deserialize a non-object');
  }
  if (obj.module) {
    if (obj.format && obj.format !== MIR_FORMAT) {
      throw new Error(`MIR: unexpected format '${obj.format}' (want '${MIR_FORMAT}')`);
    }
    if (obj.version != null && obj.version !== MIR_VERSION) {
      throw new Error(`MIR: unsupported version ${obj.version} (want ${MIR_VERSION})`);
    }
    obj = obj.module;
  }
  if (obj.kind !== 'MIRModule') {
    throw new Error('MIR: deserialized object is not a MIRModule');
  }
  if (obj.version !== MIR_VERSION) {
    throw new Error(`MIR: unsupported version ${obj.version} (want ${MIR_VERSION})`);
  }
  return obj;
}

/**
 * Render a module as text.
 * @param {any} module
 * @returns {string}
 */
export function dumpModule(module) {
  if (!module || module.kind !== 'MIRModule') {
    throw new Error('MIR: dumpModule expects a MIRModule');
  }
  const out = [];
  out.push(`; ${MIR_FORMAT} v${module.version}`);
  out.push(`module ${JSON.stringify(module.name || 'module')}`);
  const t = module.target || {};
  out.push(`target arch=${t.arch || 'generic'} words=${t.wordBits || 64} ` +
    `pointers=${t.pointerBits || 64} endian=${t.endian || 'little'}`);
  out.push('');

  for (const g of module.globals || []) {
    out.push(dumpGlobal(g));
  }
  if ((module.globals || []).length) out.push('');

  for (const d of module.declares || []) {
    const params = (d.params || []).map(typeName).join(', ');
    out.push(`declare @${d.name}(${params})${d.varargs ? ' varargs' : ''} -> ${typeName(d.retType)}`);
  }
  if ((module.declares || []).length) out.push('');

  for (const fn of module.functions || []) {
    out.push(dumpFunction(fn));
    out.push('');
  }

  if (module.init) out.push(`init @${module.init}`);
  return out.join('\n').replace(/\n+$/, '\n');
}

/**
 * Render one function as text.
 * @param {any} fn
 * @returns {string}
 */
export function dumpFunction(fn) {
  const out = [];
  const params = (fn.params || []).map((p) => `${p.id}: ${typeName(p.type)}${p.name ? ` ; ${p.name}` : ''}`);
  out.push(`define @${fn.name}(${params.join(', ')}) -> ${typeName(fn.retType)} {`);
  for (const b of fn.blocks || []) {
    out.push(`${b.label}:`);
    for (const ins of b.instrs || []) {
      out.push(`  ${dumpInstruction(ins)}`);
    }
    out.push(`  ${dumpTerminator(b.term)}`);
  }
  out.push('}');
  return out.join('\n');
}

/**
 * @param {any} g
 * @returns {string}
 */
function dumpGlobal(g) {
  const ty = typeName(g.type);
  const count = g.count && g.count !== 1 ? `[${g.count}]` : '';
  const link = g.linkage ? ` ${g.linkage}` : '';
  const align = g.align ? ` align ${g.align}` : '';
  let init = '';
  if (g.kind === 'bytes') {
    init = ` = ${JSON.stringify(g.bytes || '')}`;
  } else if (g.init) {
    init = ` = ${dumpInit(g.init)}`;
  }
  return `global @${g.name} : ${ty}${count}${align}${link}${init}`;
}

/**
 * @param {any} init
 * @returns {string}
 */
function dumpInit(init) {
  switch (init.kind) {
    case 'zero': return 'zero';
    case 'int': return String(init.value);
    case 'float': return String(init.value);
    case 'addr': return `@${init.global}`;
    case 'func': return `@${init.name}`;
    case 'bytes': return JSON.stringify(init.value ?? '');
    case 'array':
      return `[${(init.elems || []).map(dumpInit).join(', ')}]`;
    case 'struct': {
      const parts = (init.elems || []).map((e, i) => {
        const n = init.names && init.names[i];
        return n ? `${n}: ${dumpInit(e)}` : dumpInit(e);
      });
      return `{${parts.join(', ')}}`;
    }
    default: return JSON.stringify(init);
  }
}

/**
 * @param {any} ins
 * @returns {string}
 */
export function dumpInstruction(ins) {
  const id = ins.id ? `${ins.id} = ` : '';
  switch (ins.op) {
    case 'alloca':
      return `${id}alloca ${typeName(ins.type)}${ins.name ? ` ; ${ins.name}` : ''}`;
    case 'load':
      return `${id}load ${typeName(ins.type)}, ${ins.ptr}`;
    case 'store':
      return `store ${ins.value}, ${ins.ptr}`;
    case 'const':
      return `${id}const ${typeName(ins.type)} ${ins.value}`;
    case 'binop':
      return `${id}binop ${ins.binop} ${typeName(ins.type)} ${ins.left}, ${ins.right}`;
    case 'unop':
      return `${id}unop ${ins.unop} ${typeName(ins.type)} ${ins.operand}`;
    case 'icmp':
    case 'fcmp':
      return `${id}${ins.op} ${ins.pred} ${typeName(ins.type)} ${ins.left}, ${ins.right}`;
    case 'cast':
      return `${id}cast ${ins.cast} ${typeName(ins.from)} to ${typeName(ins.to)} ${ins.value}`;
    case 'gep':
      return `${id}gep ${typeName(ins.elemType)}, ${ins.base}, ${ins.index}`;
    case 'addr':
      return `${id}addr @${ins.global} : ${typeName(ins.elemType)}`;
    case 'funcaddr':
      return `${id}funcaddr @${ins.func} : ${typeName(ins.type)}`;
    case 'call': {
      const args = (ins.args || []).join(', ');
      if (ins.calleeValue) {
        return `${id}call *${ins.calleeValue}(${args})` +
          `${ins.varargs ? ' varargs' : ''} -> ${typeName(ins.retType)}`;
      }
      return `${id}call @${ins.callee}(${args})${ins.varargs ? ' varargs' : ''} -> ${typeName(ins.retType)}`;
    }
    case 'phi': {
      const inc = (ins.incoming || []).map((x) => `[${x.value}, ${x.block}]`).join(', ');
      return `${id}phi ${typeName(ins.type)} ${inc}`;
    }
    case 'select':
      return `${id}select ${ins.cond}, ${ins.left}, ${ins.right}`;
    default:
      return `${id}${ins.op} ${JSON.stringify(ins)}`;
  }
}

/**
 * @param {any} term
 * @returns {string}
 */
function dumpTerminator(term) {
  if (!term) return 'unreachable ; missing terminator';
  switch (term.op) {
    case 'br': return `br ${term.target}`;
    case 'condbr': return `condbr ${term.cond}, ${term.then}, ${term.else}`;
    case 'ret': return term.value ? `ret ${term.value}` : 'ret';
    case 'unreachable': return 'unreachable';
    default: return `${term.op} ${JSON.stringify(term)}`;
  }
}
