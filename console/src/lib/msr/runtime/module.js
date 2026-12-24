/**
 * Owned module container.
 *
 * We define this environment, so this is the `Module`: there is no separate
 * module object to defer to. A `Module` is a {@link File} interpreted as a
 * program unit. The bytes stay in the `File`; everything this layer adds is
 * explicit binding information a linker can pass around without reading a
 * filesystem, a URL, a clock or an external loader.
 *
 * The container is deliberately small. Parsing and graph resolution live in
 * `lib/lang/`; this class only holds the facts those stages produce:
 *
 *   - `file`: the owned bytes and their path/name metadata
 *   - `id`: canonical module identity, normally the workspace path
 *   - `lang`: source language (`metalscript`, `js`, `mjs`, `cjs`)
 *   - `symbol`: unique linker prefix for module-local definitions
 *   - `imports` / `exports`: static ESM binding records
 *   - `init`: optional top-level-effects function
 *   - `ast`: shared AST produced by the front end
 */

import { File } from './core.js';

/** @param {any[]|undefined} value */
function records(value) {
  return Object.freeze((value || []).map((entry) => Object.freeze({ ...entry })));
}

/**
 * @typedef {Object} ModuleImport
 * @property {string} source specifier as written in source
 * @property {'default'|'named'|'namespace'|'side-effect'} kind
 * @property {string} [imported] exported name in the source module
 * @property {string} [local] local binding in this module
 * @property {number} [line]
 */

/**
 * @typedef {Object} ModuleExport
 * @property {string} exported exported name
 * @property {string} [local] local binding in this module
 * @property {string} [source] re-exported module specifier
 * @property {string} [imported] name in a re-exported module
 * @property {boolean} [all] `export *` marker
 * @property {boolean} [default] `export default` marker
 * @property {number} [line]
 */

export class Module {
  /**
   * @param {File|any} file owned source file, or a file-shaped value
   * @param {string} [id] canonical module id
   * @param {{lang?: string, entry?: boolean, kind?: string, symbol?: string,
   *          init?: string|null, imports?: ModuleImport[], exports?: ModuleExport[],
   *          ast?: any, dependencies?: string[], metadata?: any,
   *          diagnostics?: any[]}} [options]
   */
  constructor(file, id, options = {}) {
    if (!file) throw new TypeError('Module: a source File is required');
    this.file = file instanceof File ? file : new File(
      file.bytes || file,
      file.name || '',
      {
        path: file.path || '',
        url: file.url || null,
        type: file.type || '',
        source: file.source || 'module',
        format: file.format || null,
        attributes: file.attributes || null,
        handle: file.handle || null,
        release: file.release,
      });
    this.id = String(id || this.file.path || this.file.name || '<module>');
    this.lang = String(options.lang || this.file.extension || 'js').toLowerCase();
    this.kind = String(options.kind || 'source');
    this.entry = !!options.entry;
    this.symbol = options.symbol || null;
    this.init = options.init == null ? null : options.init;
    this.imports = records(options.imports);
    this.exports = records(options.exports);
    this.dependencies = Object.freeze((options.dependencies || []).map(String));
    this.metadata = Object.freeze({ ...(options.metadata || {}) });
    this.diagnostics = options.diagnostics || [];
    /** @type {any} */
    this.ast = options.ast || null;
  }

  /** @returns {Uint8Array} the source bytes, held by the File */
  get bytes() { return this.file.bytes; }
  /** @returns {string} the source path, held by the File */
  get path() { return this.file.path; }
  /** @returns {string} the source name, held by the File */
  get name() { return this.file.name; }
  /** @returns {number} source byte length */
  get size() { return this.file.size; }

  /** @returns {string[]} exported names in source order */
  exportNames() {
    /** @type {string[]} */
    const out = [];
    for (const entry of this.exports) {
      if (!out.includes(entry.exported)) out.push(entry.exported);
    }
    return Object.freeze(out);
  }

  /**
   * Copy this module with new linker facts. The source `File` is shared; every
   * binding record is rebuilt from explicit values.
   * @param {any} options
   * @returns {Module}
   */
  with(options = {}) {
    return new Module(this.file, options.id || this.id, {
      lang: options.lang || this.lang,
      entry: options.entry === undefined ? this.entry : !!options.entry,
      kind: options.kind || this.kind,
      symbol: options.symbol || this.symbol,
      init: options.init === undefined ? this.init : options.init,
      imports: options.imports || [...this.imports],
      exports: options.exports || [...this.exports],
      ast: options.ast || this.ast,
      dependencies: options.dependencies || [...this.dependencies],
      metadata: options.metadata || { ...this.metadata },
      diagnostics: options.diagnostics || this.diagnostics,
    });
  }
}

/** Install the module container on the target we own. @param {any} target */
export function installModule(target = globalThis) {
  target.Module = Module;
  return Module;
}
