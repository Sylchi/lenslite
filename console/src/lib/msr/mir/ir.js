/**
 * MIR data model and function builder.
 *
 * Design:
 *   - One module holds globals, function definitions and external declarations.
 *   - A function is a list of basic blocks, each with a straight-line list of
 *     instructions and exactly one terminator.
 *   - Expression values are SSA (`%0`, `%1`, ...). Mutable locals are explicit
 *     `alloca` slots plus `load`/`store`, so the form is valid SSA without
 *     requiring a full mem2reg pass yet. A later promotion pass can remove the
 *     slots without changing any front end.
 *   - Instructions are plain objects: they serialize directly and stay cheap to
 *     construct. Nothing in this file knows about Java, C++, Go or a target ISA.
 */

export const MIR_VERSION = 1;
export const MIR_FORMAT = 'msr-mir';

/**
 * @param {string} [name]
 * @param {{arch?: string, wordBits?: number, pointerBits?: number, endian?: string}} [target]
 */
export function createModule(name = 'module', target = {}) {
  return {
    kind: 'MIRModule',
    version: MIR_VERSION,
    name,
    target: {
      arch: target.arch || 'generic',
      wordBits: target.wordBits || 64,
      pointerBits: target.pointerBits || 64,
      endian: target.endian || 'little',
    },
    globals: [],
    declares: [],
    functions: [],
    init: null,
  };
}

/**
 * @param {string} name
 * @param {{name?: string, type: any}[]} params
 * @param {any} retType
 * @param {{owner?: string|null, source?: any, flags?: string[]}} [opts]
 */
export function createFunction(name, params, retType, opts = {}) {
  return {
    kind: 'Function',
    name,
    owner: opts.owner || null,
    params: params.map((p, i) => ({
      name: p.name || `arg${i}`,
      id: `%arg${i}`,
      type: p.type,
    })),
    retType,
    entry: 'entry',
    blocks: [],
    source: opts.source || null,
    flags: opts.flags || [],
  };
}

/** A block with a stable label. */
export function createBlock(label) {
  return { label, instrs: [], term: null };
}

export class Builder {
  /**
   * @param {any} fn
   */
  constructor(fn) {
    this.fn = fn;
    /** @type {Map<string, any>} */
    this.blocks = new Map();
    /** @type {any} */
    this.block = null;
    this.nextId = 0;
    this.entryAllocaIndex = 0;
  }

  /** @param {string} label */
  addBlock(label) {
    if (this.blocks.has(label)) {
      throw new Error(`MIR: duplicate block '${label}' in ${this.fn.name}`);
    }
    const b = createBlock(label);
    this.blocks.set(label, b);
    this.fn.blocks.push(b);
    return b;
  }

  /** @param {string|any} label */
  useBlock(label) {
    const b = typeof label === 'string' ? this.blocks.get(label) : label;
    if (!b) throw new Error(`MIR: unknown block '${label}' in ${this.fn.name}`);
    this.block = b;
    return b;
  }

  get current() {
    if (!this.block) throw new Error(`MIR: no current block in ${this.fn.name}`);
    return this.block;
  }

  get terminated() {
    return !!(this.block && this.block.term);
  }

  newValueId() {
    return `%${this.nextId++}`;
  }

  /**
   * Append an instruction to the current block and return its result id (or
   * null for instructions that produce no value).
   * @param {string} op
   * @param {Record<string, any>} [props]
   */
  emit(op, props = {}) {
    const b = this.current;
    if (b.term) {
      throw new Error(`MIR: instruction '${op}' after terminator in ${this.fn.name}:${b.label}`);
    }
    const produces = instructionProduces(op) &&
      !(op === 'call' && props.retType && props.retType.kind === 'void');
    const ins = { op, ...props };
    if (produces) {
      ins.id = this.newValueId();
    }
    b.instrs.push(ins);
    return produces ? ins.id : null;
  }

  /**
   * Allocate a stack slot in the entry block. Allocas are kept in a prefix of
   * the entry block so they dominate every use, even when the declaration is
   * lexically later or inside a loop.
   * @param {any} type
   * @param {string} [name]
   */
  emitAlloca(type, name) {
    const entry = this.blocks.get('entry');
    if (!entry) throw new Error(`MIR: no entry block in ${this.fn.name}`);
    const id = this.newValueId();
    const ins = { id, op: 'alloca', type };
    if (name) ins.name = name;
    entry.instrs.splice(this.entryAllocaIndex++, 0, ins);
    return id;
  }

  /**
   * Append an instruction to a specific block, before its terminator. Used to
   * materialize a coercion in the branch where a value is defined after that
   * branch has already been terminated.
   * @param {string|any} label
   * @param {string} op
   * @param {Record<string, any>} [props]
   */
  emitInBlock(label, op, props = {}) {
    const b = typeof label === 'string' ? this.blocks.get(label) : label;
    if (!b) throw new Error(`MIR: unknown block '${label}' in ${this.fn.name}`);
    const produces = instructionProduces(op) &&
      !(op === 'call' && props.retType && props.retType.kind === 'void');
    const ins = { op, ...props };
    if (produces) ins.id = this.newValueId();
    b.instrs.push(ins);
    return produces ? ins.id : null;
  }

  /**
   * Set the current block's terminator.
   * @param {string} op
   * @param {Record<string, any>} [props]
   */
  term(op, props = {}) {
    const b = this.current;
    if (b.term) {
      throw new Error(`MIR: duplicate terminator in ${this.fn.name}:${b.label}`);
    }
    b.term = { op, ...props };
    return b.term;
  }
}

/** Instructions whose primary result is a value. */
export function instructionProduces(op) {
  return op !== 'store' && op !== 'br' && op !== 'condbr' &&
    op !== 'ret' && op !== 'unreachable';
}

/** The result type of a value-producing instruction, or void. */
export function instructionType(ins) {
  switch (ins.op) {
    case 'alloca': return { kind: 'ptr', elem: ins.type };
    case 'load': return ins.type;
    case 'store': return { kind: 'void' };
    case 'const': return ins.type;
    case 'binop': return ins.type;
    case 'unop': return ins.type;
    case 'icmp': case 'fcmp': return { kind: 'i1' };
    case 'cast': return ins.to;
    case 'gep': return { kind: 'ptr', elem: ins.elemType };
    case 'call': return ins.retType;
    case 'phi': case 'select': return ins.type;
    case 'addr': return { kind: 'ptr', elem: ins.elemType };
    case 'funcaddr': return ins.type;
    case 'br': case 'condbr': case 'ret': case 'unreachable':
      return { kind: 'void' };
    default:
      throw new Error(`MIR: unknown instruction '${ins.op}'`);
  }
}

/** Operand ids used by an instruction, ignoring block labels and metadata. */
export function instructionUses(ins) {
  switch (ins.op) {
    case 'load': return [ins.ptr];
    case 'store': return [ins.value, ins.ptr];
    case 'binop': return [ins.left, ins.right];
    case 'unop': return [ins.operand];
    case 'icmp': case 'fcmp': return [ins.left, ins.right];
    case 'cast': return [ins.value];
    case 'gep': return [ins.base, ins.index];
    case 'funcaddr': return [];
    case 'call': {
      const uses = [...(ins.args || [])];
      if (ins.calleeValue) uses.push(ins.calleeValue);
      return uses;
    }
    case 'phi': return (ins.incoming || []).map((x) => x.value);
    case 'select': return [ins.cond, ins.left, ins.right];
    case 'condbr': return [ins.cond];
    case 'ret': return ins.value ? [ins.value] : [];
    default: return [];
  }
}
