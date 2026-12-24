/**
 * Language front-end registry.
 *
 * One entry per source language tells the pipeline which file extensions it
 * owns, whether it needs the C preprocessor, and which parser turns text into
 * the shared AST. `lib/lang/program.js` and `lib/lang/workspace.js` read this
 * table instead of keeping private extension lists, so adding a language is a
 * registry edit plus a parser, not a search through the toolchain.
 *
 * A front end is buildable only if it produces the shared AST consumed by
 * `lib/mir/lower.js` and the AST back ends. A language that needs a different
 * IR must add an adapter, not a second pipeline.
 */

import { parse } from './parse.js';
import { parseCpp } from './cppparse.js';
import { parseRust } from './rustparse.js';
import { parseJs } from './jsparse.js';
import { parseLlvmIr } from '../llvm/parse.js';

/**
 * @typedef {Object} Frontend
 * @property {string} id
 * @property {'managed'|'cpp'|'rust'|'js'|'llvm'} kind
 * @property {string[]} extensions       explicit build inputs (case-insensitive)
 * @property {string[]} [workspaceExtensions] extra files to keep in memory
 * @property {boolean} [preprocess]      run the C preprocessor before parsing
 * @property {boolean} [direct]          parser returns a MIR module, not the AST
 * @property {Function} parse            (text, path, opts?) -> shared AST or MIR
 */

/** @type {Frontend[]} */
export const FRONTENDS = Object.freeze([
  {
    id: 'java',
    kind: 'managed',
    extensions: ['.java'],
    parse,
  },
  {
    id: 'kotlin',
    kind: 'managed',
    extensions: ['.kt', '.kts'],
    parse,
  },
  {
    id: 'aidl',
    kind: 'managed',
    extensions: ['.aidl'],
    parse,
  },
  {
    id: 'cpp',
    kind: 'cpp',
    extensions: ['.c', '.cc', '.cpp', '.cxx', '.c++', '.h', '.hh', '.hpp', '.hxx', '.h++'],
    workspaceExtensions: ['.inc', '.ipp', '.inl', '.tpp', '.tcc', '.m', '.mm', '.s', '.S'],
    preprocess: true,
    parse: parseCpp,
  },
  {
    id: 'rust',
    kind: 'rust',
    extensions: ['.rs'],
    parse: parseRust,
  },
  {
    id: 'metalscript',
    kind: 'metalscript',
    // `.ms` is the Metalscript name for a module. `.js`/`.mjs`/`.cjs` stay
    // accepted because Metalscript is a JS superset: every existing module is
    // already valid source, and the bootable toolchain links the runtime in.
    extensions: ['.ms', '.mjs', '.cjs', '.js'],
    parse: parseJs,
  },
  {
    id: 'llvm',
    kind: 'llvm',
    extensions: ['.ll'],
    direct: true,
    parse: parseLlvmIr,
  },
].map(Object.freeze));

/** Extensions the coverage tools count as C/C++ translation units. */
export const CPP_TU_EXTENSIONS = Object.freeze(['.c', '.cc', '.cpp', '.cxx']);

/** Lower-cased extension of `path` ('' when there is none). */
export function extensionOf(path) {
  const name = String(path);
  const slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
  const dot = name.lastIndexOf('.');
  return dot > slash ? name.slice(dot).toLowerCase() : '';
}

/** @type {Map<string, Frontend>} */
const BY_EXTENSION = new Map();
for (const frontend of FRONTENDS) {
  for (const ext of frontend.extensions) BY_EXTENSION.set(ext.toLowerCase(), frontend);
}

/**
 * Front end owning `path`, or null when the extension is not a build input.
 * @param {string} path
 * @returns {Frontend|null}
 */
export function frontendFor(path) {
  return BY_EXTENSION.get(extensionOf(path)) || null;
}

/** True when `path` is a build input with a registered front end. */
export function isTranslationUnit(path) {
  return frontendFor(path) !== null;
}

/**
 * Every extension a build should keep in memory: explicit inputs plus files
 * that front ends resolve (headers, included fragments).
 * @returns {Set<string>}
 */
export function workspaceExtensions() {
  const out = new Set();
  for (const frontend of FRONTENDS) {
    for (const ext of frontend.extensions) out.add(ext);
    for (const ext of frontend.workspaceExtensions || []) out.add(ext);
  }
  return out;
}

/** Front ends of one kind, in registry order. @param {string} kind */
export function frontendsOfKind(kind) {
  return FRONTENDS.filter((f) => f.kind === kind);
}
