/**
 * WebAssembly module assembler.
 *
 * The builder owns type interning, imported/defined function indices, data
 * segments, globals and exports. Code generators declare every function before
 * emitting bodies, which keeps forward calls and indirect-call table indices
 * simple.
 */

import {
  ByteWriter, Code, V, constExpr, functype, limits, section, SECTION,
} from './encode.js';

export class WasmModule {
  /** @param {string} [name] */
  constructor(name = 'module') {
    this.name = name;
    /** @type {{params: string[], results: string[], index: number}[]} */
    this.types = [];
    /** @type {Map<string, number>} */
    this.typeMap = new Map();
    /** @type {{module: string, name: string, type: number}[]} */
    this.imports = [];
    /** @type {{name: string, type: number, code: Code|null}[]} */
    this.functions = [];
    /** @type {{name: string, type: string, mutable: boolean, value: any, index: number}[]} */
    this.globals = [];
    /** @type {{name: string, kind: number, index: number}[]} */
    this.exports = [];
    this.memoryPages = 0;
    this.tableSize = 0;
    /** @type {number[]} */
    this.elements = [];
    /** @type {{offset: number, bytes: Uint8Array}[]} */
    this.data = [];
    this.start = null;
  }

  /** @param {string[]} params @param {string[]} results */
  type(params, results) {
    const key = `${params.join(',')}->${results.join(',')}`;
    const found = this.typeMap.get(key);
    if (found !== undefined) return found;
    const index = this.types.length;
    this.types.push({ params, results, index });
    this.typeMap.set(key, index);
    return index;
  }

  /**
   * Add a function import. Imports must be added before any defined function.
   * @param {string} module @param {string} name
   * @param {string[]} params @param {string[]} results
   */
  importFunction(module, name, params, results) {
    const type = this.type(params, results);
    const index = this.imports.length;
    this.imports.push({ module, name, type, index });
    return index;
  }

  /**
   * Reserve a function index and type. The body is supplied later with
   * `defineFunction`, once all callees have indices.
   * @param {string} name @param {string[]} params @param {string[]} results
   */
  declareFunction(name, params, results) {
    const type = this.type(params, results);
    const index = this.imports.length + this.functions.length;
    this.functions.push({ name, type, code: null, index });
    return index;
  }

  /** @param {number} index @param {Code} code */
  defineFunction(index, code) {
    const f = this.functions[index - this.imports.length];
    if (!f) throw new Error(`wasm: function index ${index} is not defined here`);
    f.code = code;
    return this;
  }

  /** @param {string} name */
  findFunction(name) {
    const f = this.functions.find((x) => x.name === name);
    return f ? f.index : -1;
  }

  /** @param {string} name @param {string} type @param {boolean} mutable @param {any} value */
  addGlobal(name, type, mutable, value) {
    const index = this.globals.length;
    this.globals.push({ name, type, mutable, value, index });
    return index;
  }

  /** @param {string} name @param {number} kind @param {number} index */
  addExport(name, kind, index) {
    this.exports.push({ name, kind, index });
    return this;
  }

  exportFunction(name, index) {
    return this.addExport(name, 0x00, index);
  }

  exportTable(name, index) {
    return this.addExport(name, 0x01, index);
  }

  exportMemory(name, index) {
    return this.addExport(name, 0x02, index);
  }

  exportGlobal(name, index) {
    return this.addExport(name, 0x03, index);
  }

  /** @param {number} pages */
  setMemory(pages) {
    this.memoryPages = Math.max(1, Math.ceil(pages));
    return this;
  }

  /** @param {number} count */
  setTable(count) {
    this.tableSize = count;
    return this;
  }

  /** @param {number[]} indices */
  setElements(indices) {
    this.elements = indices;
    if (indices.length > this.tableSize) this.tableSize = indices.length;
    return this;
  }

  /** @param {number} offset @param {Uint8Array|Buffer} bytes */
  addData(offset, bytes) {
    this.data.push({ offset, bytes: bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes) });
    return this;
  }

  encode() {
    /** @type {Buffer[]} */
    const chunks = [];

    if (this.types.length) {
      const w = new ByteWriter();
      w.vec(this.types, (out, t) => out.raw(functype(t.params, t.results)));
      chunks.push(section(SECTION.type, w.toBuffer()));
    }

    if (this.imports.length) {
      const w = new ByteWriter();
      w.vec(this.imports, (out, imp) => {
        out.str(imp.module).str(imp.name).u8(0x00).u32(imp.type);
      });
      chunks.push(section(SECTION.import, w.toBuffer()));
    }

    if (this.functions.length) {
      const w = new ByteWriter();
      w.vec(this.functions, (out, f) => out.u32(f.type));
      chunks.push(section(SECTION.func, w.toBuffer()));
    }

    if (this.tableSize > 0) {
      const w = new ByteWriter();
      w.u32(1).u8(V.funcref).raw(limits(this.tableSize));
      chunks.push(section(SECTION.table, w.toBuffer()));
    }

    if (this.memoryPages > 0) {
      const w = new ByteWriter();
      w.u32(1).raw(limits(this.memoryPages));
      chunks.push(section(SECTION.memory, w.toBuffer()));
    }

    if (this.globals.length) {
      const w = new ByteWriter();
      w.vec(this.globals, (out, g) => {
        out.u8(V.byte(g.type)).u8(g.mutable ? 0x01 : 0x00);
        out.raw(constExpr(g.type, g.value));
      });
      chunks.push(section(SECTION.global, w.toBuffer()));
    }

    if (this.exports.length) {
      const w = new ByteWriter();
      w.vec(this.exports, (out, e) => {
        out.str(e.name).u8(e.kind).u32(e.index);
      });
      chunks.push(section(SECTION.export, w.toBuffer()));
    }

    if (this.start !== null) {
      const w = new ByteWriter();
      w.u32(this.start);
      chunks.push(section(SECTION.start, w.toBuffer()));
    }

    if (this.elements.length) {
      const w = new ByteWriter();
      w.u32(1); // one active element segment, table 0
      w.u8(0x00);
      w.raw(constExpr('i32', 0));
      w.vec(this.elements, (out, idx) => out.u32(idx));
      chunks.push(section(SECTION.element, w.toBuffer()));
    }

    if (this.functions.length) {
      const w = new ByteWriter();
      w.vec(this.functions, (out, f) => {
        if (!f.code) throw new Error(`wasm: function '${f.name}' has no body`);
        const body = f.code.build();
        out.u32(body.length).raw(body);
      });
      chunks.push(section(SECTION.code, w.toBuffer()));
    }

    for (const seg of this.data) {
      const w = new ByteWriter();
      w.u32(1); // one data segment, memory 0
      w.u8(0x00);
      w.raw(constExpr('i32', seg.offset));
      w.u32(seg.bytes.length).raw(seg.bytes);
      chunks.push(section(SECTION.data, w.toBuffer()));
    }

    const magic = Buffer.from([0x00, 0x61, 0x73, 0x6d]);
    const version = Buffer.from([0x01, 0x00, 0x00, 0x00]);
    return Buffer.concat([magic, version, ...chunks]);
  }
}
