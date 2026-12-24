/**
 * In-memory synchronous filesystem.
 *
 * This is the reference implementation of the file contract described in
 * `README.md`. A file is a named byte extent plus a namespace, handles,
 * offsets and metadata: all owned data, all computed here. Durability and
 * cross-process visibility are I/O and live at the machine boundary
 * (`lib/platform/fs.ms`); they are not part of what a file *is*.
 *
 * `createMemoryFs()` implements the subset of the filesystem API the repository
 * uses, including descriptors, so modules that stream output (the image
 * writer) work unchanged with either implementation.
 *
 * Paths are always POSIX-style and are resolved against the filesystem's own
 * working directory, never an ambient process. `ByteBuffer` is the byte return
 * type so the adapter also works where `Buffer` is not installed.
 */

import { posix } from '../platform/path.js';
import { ByteBuffer } from '../platform/buffer.js';

const { basename, dirname, isAbsolute, join, normalize } = posix;

const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;

const FILE_MODE = 0o644;
const DIR_MODE = 0o755;

/** Permission and open(2) flags used by callers. */
export const constants = Object.freeze({
  F_OK: 0,
  R_OK: 4,
  W_OK: 2,
  X_OK: 1,
  O_RDONLY: 0,
  O_WRONLY: 1,
  O_RDWR: 2,
  O_CREAT: 0o100,
  O_EXCL: 0o200,
  O_TRUNC: 0o1000,
  O_APPEND: 0o2000,
  COPYFILE_EXCL: 1,
});

/**
 * @typedef {{kind: 'file', data: ByteBuffer, mode: number, mtimeMs: number,
 *            ctimeMs: number, ino: number}} FileNode
 * @typedef {{kind: 'dir', children: Set<string>, mode: number, mtimeMs: number,
 *            ctimeMs: number, ino: number}} DirNode
 * @typedef {{kind: 'symlink', target: string, mode: number, mtimeMs: number,
 *            ctimeMs: number, ino: number}} LinkNode
 * @typedef {FileNode|DirNode|LinkNode} VfsNode
 */

/** @param {string} code @param {string} syscall @param {string} path */
export function fsError(code, syscall, path) {
  const error = new Error(`${code}: ${syscall} '${path}'`);
  error.code = code;
  error.errno = code;
  error.syscall = syscall;
  error.path = path;
  return error;
}

/** @param {unknown} value @param {string} name */
function requireString(value, name) {
  if (typeof value !== 'string') {
    throw new TypeError(`The "${name}" argument must be of type string. Received ${typeof value}`);
  }
  return value;
}

/**
 * Minimal `fs.Stats` replacement.
 */
export class Stats {
  /** @param {VfsNode} node */
  constructor(node) {
    const size = node.kind === 'file'
      ? node.data.length
      : node.kind === 'symlink' ? node.target.length : 4096;
    this.dev = 0;
    this.ino = node.ino;
    this.mode = node.mode;
    this.nlink = 1;
    this.uid = 0;
    this.gid = 0;
    this.rdev = 0;
    this.size = size;
    this.blksize = 4096;
    this.blocks = Math.ceil(size / 512);
    this.atimeMs = node.mtimeMs;
    this.mtimeMs = node.mtimeMs;
    this.ctimeMs = node.ctimeMs;
    this.birthtimeMs = node.ctimeMs;
    this.atime = new Date(node.mtimeMs);
    this.mtime = new Date(node.mtimeMs);
    this.ctime = new Date(node.ctimeMs);
    this.birthtime = new Date(node.ctimeMs);
  }

  isFile() { return (this.mode & 0o170000) === S_IFREG; }
  isDirectory() { return (this.mode & 0o170000) === S_IFDIR; }
  isSymbolicLink() { return (this.mode & 0o170000) === S_IFLNK; }
  isBlockDevice() { return false; }
  isCharacterDevice() { return false; }
  isFIFO() { return false; }
  isSocket() { return false; }
}

/**
 * Minimal `fs.Dirent` replacement. `readdirSync(..., { withFileTypes: true })`
 * returns these.
 */
export class Dirent {
  /** @param {string} name @param {string} kind @param {string} parentPath */
  constructor(name, kind, parentPath) {
    this.name = name;
    this.parentPath = parentPath;
    this.path = parentPath;
    this.kind = kind;
  }

  isFile() { return this.kind === 'file'; }
  isDirectory() { return this.kind === 'dir'; }
  isSymbolicLink() { return this.kind === 'symlink'; }
  isBlockDevice() { return false; }
  isCharacterDevice() { return false; }
  isFIFO() { return false; }
  isSocket() { return false; }
}

/**
 * A synchronous in-memory filesystem.
 */
export class MemoryFileSystem {
  /** @param {{cwd?: string, dirs?: Iterable<string>,
   *           files?: Iterable<[string, string|Uint8Array]>|Record<string, string|Uint8Array>}} [options] */
  constructor(options = {}) {
    /** @type {Map<string, VfsNode>} */
    this.nodes = new Map();
    /** @type {Map<number, {node: FileNode, path: string, position: number,
     *   readable: boolean, writable: boolean, append: boolean}>} */
    this.fds = new Map();
    this.nextFd = 3;
    this.nextIno = 1;
    this.tempSeq = 0;
    this.cwdPath = options.cwd ? this.absolute(options.cwd) : '/';
    this.constants = constants;
    this.promises = this._promiseSurface();

    this.addDir('/', DIR_MODE);
    for (const dir of options.dirs || []) this.mkdirSync(dir, { recursive: true });

    if (options.files) {
      const entries = options.files instanceof Map
        ? options.files
        : Object.entries(options.files);
      for (const [path, content] of entries) this.seedFile(path, content);
    }
  }

  /* ------------------------------------------------------------- paths -- */

  /** @param {string} input @returns {string} */
  absolute(input) {
    requireString(input, 'path');
    if (!input) throw fsError('ENOENT', 'open', input);
    let path = isAbsolute(input) ? normalize(input) : normalize(join(this.cwdPath, input));
    // Node treats a trailing slash as "must be a directory"; the VFS keys
    // directories without it, so fold it away.
    while (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
    return path;
  }

  /** @returns {string} */
  cwd() {
    return this.cwdPath;
  }

  /** @param {string} input */
  chdir(input) {
    const path = this.absolute(input);
    const node = this.nodes.get(path);
    if (!node) throw fsError('ENOENT', 'chdir', input);
    if (node.kind !== 'dir') throw fsError('ENOTDIR', 'chdir', input);
    this.cwdPath = path;
    return undefined;
  }

  /**
   * Resolve a path. Intermediate components must be real directories; the
   * final component is optionally followed when it is a symlink.
   * @param {string} input
   * @param {boolean} [followFinal]
   * @returns {{path: string, node: VfsNode|undefined}}
   */
  lookup(input, followFinal = true) {
    let path = this.absolute(input);
    for (let depth = 0; depth < 40; depth++) {
      const node = this.nodes.get(path);
      if (!node || !followFinal || node.kind !== 'symlink') return { path, node };
      const target = isAbsolute(node.target)
        ? node.target
        : join(dirname(path), node.target);
      path = normalize(target);
    }
    throw fsError('ELOOP', 'stat', input);
  }

  /** @param {string} input @param {string} syscall @returns {VfsNode} */
  requireNode(input, syscall, followFinal = true) {
    const { node } = this.lookup(input, followFinal);
    if (!node) throw fsError('ENOENT', syscall, input);
    return node;
  }

  /** @param {string} input @param {string} syscall @returns {DirNode} */
  requireDir(input, syscall) {
    const node = this.requireNode(input, syscall, true);
    if (node.kind !== 'dir') throw fsError('ENOTDIR', syscall, input);
    return node;
  }

  /** @param {string} path @param {number} mode */
  addDir(path, mode) {
    if (this.nodes.has(path)) return;
    if (path === '/') {
      this.nodes.set('/', {
        kind: 'dir', children: new Set(), mode: S_IFDIR | mode,
        mtimeMs: Date.now(), ctimeMs: Date.now(), ino: this.nextIno++,
      });
      return;
    }
    const parent = dirname(path);
    const parentNode = this.requireDir(parent, 'mkdir');
    const node = {
      kind: 'dir', children: new Set(), mode: S_IFDIR | mode,
      mtimeMs: Date.now(), ctimeMs: Date.now(), ino: this.nextIno++,
    };
    this.nodes.set(path, node);
    parentNode.children.add(basename(path));
  }

  /** @param {string} path */
  removeNode(path) {
    const node = this.nodes.get(path);
    if (!node) return;
    this.nodes.delete(path);
    if (path !== '/') {
      const parent = this.nodes.get(dirname(path));
      if (parent && parent.kind === 'dir') parent.children.delete(basename(path));
    }
  }

  /** @param {string} path @param {string|Uint8Array|ArrayBuffer|number[]} content */
  seedFile(path, content) {
    const absolute = this.absolute(path);
    this.mkdirSync(dirname(absolute), { recursive: true });
    this.writeFileSync(absolute, content);
  }

  /** @param {unknown} data @param {string} [encoding] @returns {ByteBuffer} */
  toBytes(data, encoding) {
    if (typeof data === 'string') return ByteBuffer.from(data, encoding);
    if (data instanceof Uint8Array) return ByteBuffer.from(data);
    if (data instanceof ArrayBuffer) return ByteBuffer.from(data);
    if (Array.isArray(data)) return ByteBuffer.from(data);
    throw new TypeError('data must be a string, Buffer, Uint8Array or ArrayBuffer');
  }

  /* -------------------------------------------------------------- read -- */

  /**
   * @param {string|number} path
   * @param {string|{encoding?: string|null, flag?: string}} [options]
   * @returns {ByteBuffer|string}
   */
  readFileSync(path, options = {}) {
    options ||= {};
    const encoding = typeof options === 'string' ? options : options.encoding;
    let node;
    if (typeof path === 'number') {
      node = this.requireFd(path, 'read').node;
    } else {
      node = this.requireNode(path, 'read', true);
    }
    if (node.kind !== 'file') throw fsError('EISDIR', 'read', String(path));
    const bytes = ByteBuffer.from(node.data);
    return encoding ? bytes.toString(encoding) : bytes;
  }

  /**
   * @param {string} path
   * @param {{withFileTypes?: boolean, recursive?: boolean, encoding?: string}|string} [options]
   * @returns {string[]|Dirent[]}
   */
  readdirSync(path, options = {}) {
    options ||= {};
    const opts = typeof options === 'string' ? { encoding: options } : options;
    const { path: dir, node } = this.lookup(path, true);
    if (!node) throw fsError('ENOENT', 'scandir', path);
    if (node.kind !== 'dir') throw fsError('ENOTDIR', 'scandir', path);
    const names = [...node.children].sort();
    if (!opts.withFileTypes) return names;
    return names.map((name) => {
      const child = this.nodes.get(join(dir, name));
      return new Dirent(name, child ? child.kind : 'file', dir);
    });
  }

  /**
   * Return the whole tree as one flat snapshot.
   *
   * This is the "load once" view. Consumers that need every file (the stage-0
   * scanner, recursive walkers) should read this instead of issuing a
   * `readdirSync`/`statSync` pair per directory and per entry.
   *
   * @returns {{
   *   files: Array<{path: string, data: ByteBuffer, size: number, mode: number, mtimeMs: number}>,
   *   dirs: Array<{path: string, mode: number, mtimeMs: number}>,
   *   symlinks: Array<{path: string, target: string, mode: number, mtimeMs: number}>,
   * }}
   */
  snapshot() {
    /** @type {Array<{path: string, data: ByteBuffer, size: number, mode: number, mtimeMs: number}>} */
    const files = [];
    /** @type {Array<{path: string, mode: number, mtimeMs: number}>} */
    const dirs = [];
    /** @type {Array<{path: string, target: string, mode: number, mtimeMs: number}>} */
    const symlinks = [];
    for (const [path, node] of this.nodes) {
      if (path === '/') continue;
      if (node.kind === 'file') {
        files.push({
          path, data: node.data, size: node.data.length,
          mode: node.mode, mtimeMs: node.mtimeMs,
        });
      } else if (node.kind === 'dir') {
        dirs.push({ path, mode: node.mode, mtimeMs: node.mtimeMs });
      } else {
        symlinks.push({ path, target: node.target, mode: node.mode, mtimeMs: node.mtimeMs });
      }
    }
    const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    files.sort(byPath);
    dirs.sort(byPath);
    symlinks.sort(byPath);
    return { files, dirs, symlinks };
  }

  /**
   * @param {string} path
   * @param {{throwIfNoEntry?: boolean}} [options]
   * @returns {Stats|undefined}
   */
  statSync(path, options = {}) {
    options ||= {};
    const { node } = this.lookup(path, true);
    if (!node) {
      if (options.throwIfNoEntry === false) return undefined;
      throw fsError('ENOENT', 'stat', path);
    }
    return new Stats(node);
  }

  /**
   * @param {string} path
   * @param {{throwIfNoEntry?: boolean}} [options]
   * @returns {Stats|undefined}
   */
  lstatSync(path, options = {}) {
    options ||= {};
    const { node } = this.lookup(path, false);
    if (!node) {
      if (options.throwIfNoEntry === false) return undefined;
      throw fsError('ENOENT', 'lstat', path);
    }
    return new Stats(node);
  }

  /** @param {string} path @returns {boolean} */
  existsSync(path) {
    try {
      return !!this.lookup(path, true).node;
    } catch {
      return false;
    }
  }

  /** @param {string} path @param {number} [mode] */
  accessSync(path, mode = constants.F_OK) {
    const node = this.requireNode(path, 'access', true);
    if (mode & constants.W_OK && !(node.mode & 0o222)) {
      throw fsError('EACCES', 'access', path);
    }
    if (mode & constants.R_OK && !(node.mode & 0o444)) {
      throw fsError('EACCES', 'access', path);
    }
    if (mode & constants.X_OK && !(node.mode & 0o111)) {
      throw fsError('EACCES', 'access', path);
    }
    return undefined;
  }

  /** @param {string} path @returns {string} */
  readlinkSync(path) {
    const node = this.requireNode(path, 'readlink', false);
    if (node.kind !== 'symlink') throw fsError('EINVAL', 'readlink', path);
    return node.target;
  }

  /** @param {string} path @returns {string} */
  realpathSync(path) {
    const { path: real, node } = this.lookup(path, true);
    if (!node) throw fsError('ENOENT', 'realpath', path);
    return real;
  }

  /* ------------------------------------------------------------- write -- */

  /**
   * @param {string} path
   * @param {string|Uint8Array|ArrayBuffer|number[]} data
   * @param {string|{encoding?: string, mode?: number, flag?: string}} [options]
   */
  writeFileSync(path, data, options = {}) {
    options ||= {};
    const opts = typeof options === 'string' ? { encoding: options } : options;
    const bytes = this.toBytes(data, opts.encoding);
    const { path: target, node } = this.lookup(path, true);
    if (node) {
      if (node.kind === 'dir') throw fsError('EISDIR', 'open', path);
      if (node.kind !== 'file') throw fsError('EINVAL', 'open', path);
      if (String(opts.flag || 'w').startsWith('x')) throw fsError('EEXIST', 'open', path);
      node.data = bytes;
      node.mode = S_IFREG | (opts.mode ?? (node.mode & 0o7777));
      node.mtimeMs = Date.now();
      node.ctimeMs = node.mtimeMs;
      return undefined;
    }
    const parent = dirname(target);
    this.requireDir(parent, 'open');
    this.nodes.set(target, {
      kind: 'file', data: bytes, mode: S_IFREG | (opts.mode ?? FILE_MODE),
      mtimeMs: Date.now(), ctimeMs: Date.now(), ino: this.nextIno++,
    });
    this.nodes.get(parent).children.add(basename(target));
    return undefined;
  }

  /**
   * @param {string} path
   * @param {string|Uint8Array|ArrayBuffer|number[]} data
   * @param {string|{encoding?: string, mode?: number}} [options]
   */
  appendFileSync(path, data, options = {}) {
    options ||= {};
    const opts = typeof options === 'string' ? { encoding: options } : options;
    const bytes = this.toBytes(data, opts.encoding);
    const { path: target, node } = this.lookup(path, true);
    if (!node) {
      this.writeFileSync(target, bytes, opts);
      return undefined;
    }
    if (node.kind !== 'file') throw fsError('EISDIR', 'open', path);
    const old = node.data;
    const next = new ByteBuffer(old.length + bytes.length);
    next.set(old, 0);
    next.set(bytes, old.length);
    node.data = next;
    node.mtimeMs = Date.now();
    node.ctimeMs = node.mtimeMs;
    return undefined;
  }

  /**
   * @param {string} path
   * @param {{recursive?: boolean, mode?: number}} [options]
   */
  mkdirSync(path, options = {}) {
    options ||= {};
    const target = this.absolute(path);
    const recursive = !!options.recursive;
    const mode = options.mode ?? DIR_MODE;
    const existing = this.nodes.get(target);
    if (existing) {
      if (existing.kind === 'dir' && recursive) return undefined;
      throw fsError('EEXIST', 'mkdir', path);
    }
    if (!recursive) {
      this.requireDir(dirname(target), 'mkdir');
      this.addDir(target, mode);
      return undefined;
    }
    /** @type {string[]} */
    const chain = [];
    let cursor = target;
    for (;;) {
      const node = this.nodes.get(cursor);
      if (node) {
        if (node.kind !== 'dir') throw fsError('ENOTDIR', 'mkdir', path);
        break;
      }
      chain.push(cursor);
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
    for (let i = chain.length - 1; i >= 0; i--) this.addDir(chain[i], mode);
    return undefined;
  }

  /** @param {string} path */
  unlinkSync(path) {
    const { node } = this.lookup(path, false);
    if (!node) throw fsError('ENOENT', 'unlink', path);
    if (node.kind === 'dir') throw fsError('EISDIR', 'unlink', path);
    this.removeNode(this.absolute(path));
    return undefined;
  }

  /**
   * @param {string} path
   * @param {{recursive?: boolean}} [options]
   */
  rmdirSync(path, options = {}) {
    options ||= {};
    const target = this.absolute(path);
    const node = this.requireNode(path, 'rmdir', false);
    if (node.kind !== 'dir') throw fsError('ENOTDIR', 'rmdir', path);
    if (node.children.size > 0) {
      if (!options.recursive) throw fsError('ENOTEMPTY', 'rmdir', path);
      const parent = this.nodes.get(dirname(target));
      if (parent && parent.kind === 'dir') parent.children.delete(basename(target));
      for (const key of [...this.nodes.keys()]) {
        if (key === target || key.startsWith(target === '/' ? '/' : `${target}/`)) {
          this.nodes.delete(key);
        }
      }
      return undefined;
    }
    this.removeNode(target);
    return undefined;
  }

  /**
   * @param {string} path
   * @param {{recursive?: boolean, force?: boolean}} [options]
   */
  rmSync(path, options = {}) {
    options ||= {};
    const target = this.absolute(path);
    const node = this.nodes.get(target);
    if (!node) {
      if (options.force) return undefined;
      throw fsError('ENOENT', 'rm', path);
    }
    if (node.kind === 'dir') {
      if (!options.recursive && node.children.size > 0) {
        throw fsError('ENOTEMPTY', 'rm', path);
      }
      const parent = this.nodes.get(dirname(target));
      if (parent && parent.kind === 'dir') parent.children.delete(basename(target));
      for (const key of [...this.nodes.keys()]) {
        if (key === target || key.startsWith(target === '/' ? '/' : `${target}/`)) {
          this.nodes.delete(key);
        }
      }
      return undefined;
    }
    this.removeNode(target);
    return undefined;
  }

  /**
   * @param {string} oldPath
   * @param {string} newPath
   */
  renameSync(oldPath, newPath) {
    const from = this.absolute(oldPath);
    const to = this.absolute(newPath);
    const node = this.nodes.get(from);
    if (!node) throw fsError('ENOENT', 'rename', oldPath);
    this.requireDir(dirname(to), 'rename');
    if (from === to) return undefined;

    const existing = this.nodes.get(to);
    if (existing) {
      if (existing.kind === 'dir') {
        if (existing.children.size > 0) throw fsError('ENOTEMPTY', 'rename', newPath);
      } else if (node.kind === 'dir') {
        throw fsError('ENOTDIR', 'rename', newPath);
      }
      this.removeNode(to);
    }

    if (node.kind === 'dir') {
      const moved = [];
      for (const [key, child] of this.nodes) {
        if (key === from || key.startsWith(`${from}/`)) moved.push([key, child]);
      }
      for (const [key] of moved) this.nodes.delete(key);
      const oldParent = this.nodes.get(dirname(from));
      if (oldParent && oldParent.kind === 'dir') oldParent.children.delete(basename(from));
      for (const [key, child] of moved) {
        this.nodes.set(`${to}${key.slice(from.length)}`, child);
      }
      const newParent = this.nodes.get(dirname(to));
      if (newParent && newParent.kind === 'dir') newParent.children.add(basename(to));
      return undefined;
    }

    this.nodes.delete(from);
    const oldParent = this.nodes.get(dirname(from));
    if (oldParent && oldParent.kind === 'dir') oldParent.children.delete(basename(from));
    this.nodes.set(to, node);
    const newParent = this.nodes.get(dirname(to));
    if (newParent && newParent.kind === 'dir') newParent.children.add(basename(to));
    return undefined;
  }

  /**
   * @param {string} src
   * @param {string} dest
   * @param {number} [mode]
   */
  copyFileSync(src, dest, mode = 0) {
    const source = this.requireNode(src, 'copyfile', true);
    if (source.kind !== 'file') throw fsError('EISDIR', 'copyfile', src);
    if (mode & constants.COPYFILE_EXCL && this.existsSync(dest)) {
      throw fsError('EEXIST', 'copyfile', dest);
    }
    this.writeFileSync(dest, ByteBuffer.from(source.data), { mode: source.mode & 0o7777 });
    return undefined;
  }

  /**
   * @param {string} target
   * @param {string} path
   * @param {string} [type]
   */
  symlinkSync(target, path, type = 'file') {
    const linkPath = this.absolute(path);
    if (this.nodes.has(linkPath)) throw fsError('EEXIST', 'symlink', path);
    this.requireDir(dirname(linkPath), 'symlink');
    this.nodes.set(linkPath, {
      kind: 'symlink', target: String(target), mode: S_IFLNK | 0o777,
      mtimeMs: Date.now(), ctimeMs: Date.now(), ino: this.nextIno++,
    });
    const parent = this.nodes.get(dirname(linkPath));
    if (parent && parent.kind === 'dir') parent.children.add(basename(linkPath));
    return undefined;
  }

  /** @param {string} path @param {number} mode */
  chmodSync(path, mode) {
    const node = this.requireNode(path, 'chmod', true);
    node.mode = (node.mode & 0o170000) | (Number(mode) & 0o7777);
    node.ctimeMs = Date.now();
    return undefined;
  }

  /** @param {string} path @param {number} mode */
  lchmodSync(path, mode) {
    const node = this.requireNode(path, 'lchmod', false);
    node.mode = (node.mode & 0o170000) | (Number(mode) & 0o7777);
    node.ctimeMs = Date.now();
    return undefined;
  }

  /**
   * @param {string} prefix
   * @param {{encoding?: string, mode?: number}} [options]
   * @returns {string}
   */
  mkdtempSync(prefix, options = {}) {
    options ||= {};
    const base = this.absolute(prefix);
    const parent = dirname(base);
    const name = basename(base);
    this.requireDir(parent, 'mkdtemp');
    for (let i = 0; i < 10000; i++) {
      const suffix = `${(this.tempSeq++).toString(36).padStart(4, '0')}${Math.random()
        .toString(36).slice(2, 6)}`;
      const candidate = join(parent, name + suffix);
      if (!this.nodes.has(candidate)) {
        this.addDir(candidate, options.mode ?? 0o700);
        return candidate;
      }
    }
    throw fsError('EEXIST', 'mkdtemp', prefix);
  }

  /* ------------------------------------------------------- descriptors -- */

  /** @param {string|number} flags */
  parseFlags(flags) {
    if (typeof flags === 'number') {
      const access = flags & 3;
      return {
        readable: access !== constants.O_WRONLY,
        writable: access !== constants.O_RDONLY,
        create: !!(flags & constants.O_CREAT),
        truncate: !!(flags & constants.O_TRUNC),
        append: !!(flags & constants.O_APPEND),
        exclusive: !!(flags & constants.O_EXCL),
      };
    }
    const text = String(flags || 'r');
    return {
      readable: text.startsWith('r') || text.includes('+'),
      writable: text.startsWith('w') || text.startsWith('a') || text.includes('+'),
      create: text.startsWith('w') || text.startsWith('a'),
      truncate: text.startsWith('w'),
      append: text.startsWith('a'),
      exclusive: text.includes('x'),
    };
  }

  /** @param {number} fd @param {string} syscall */
  requireFd(fd, syscall) {
    const record = this.fds.get(fd);
    if (!record) throw fsError('EBADF', syscall, String(fd));
    return record;
  }

  /**
   * @param {string} path
   * @param {string|number} [flags]
   * @param {number} [mode]
   * @returns {number}
   */
  openSync(path, flags = 'r', mode = FILE_MODE) {
    const opts = this.parseFlags(flags);
    const { path: target, node: existing } = this.lookup(path, true);
    let node = existing;
    if (!node) {
      if (!opts.create) throw fsError('ENOENT', 'open', path);
      this.requireDir(dirname(target), 'open');
      node = {
        kind: 'file', data: new ByteBuffer(0), mode: S_IFREG | mode,
        mtimeMs: Date.now(), ctimeMs: Date.now(), ino: this.nextIno++,
      };
      this.nodes.set(target, node);
      const parent = this.nodes.get(dirname(target));
      if (parent && parent.kind === 'dir') parent.children.add(basename(target));
    } else {
      if (node.kind === 'dir') throw fsError('EISDIR', 'open', path);
      if (node.kind !== 'file') throw fsError('EINVAL', 'open', path);
      if (opts.exclusive) throw fsError('EEXIST', 'open', path);
      if (opts.truncate) {
        node.data = new ByteBuffer(0);
        node.mtimeMs = Date.now();
        node.ctimeMs = node.mtimeMs;
      }
    }

    const fd = this.nextFd++;
    this.fds.set(fd, {
      node,
      path: target,
      position: opts.append ? node.data.length : 0,
      readable: opts.readable,
      writable: opts.writable,
      append: opts.append,
    });
    return fd;
  }

  /** @param {number} fd */
  closeSync(fd) {
    if (!this.fds.has(fd)) throw fsError('EBADF', 'close', String(fd));
    this.fds.delete(fd);
    return undefined;
  }

  /** @param {number} fd @returns {Stats} */
  fstatSync(fd) {
    return new Stats(this.requireFd(fd, 'fstat').node);
  }

  /** @param {number} fd */
  fsyncSync(fd) {
    this.requireFd(fd, 'fsync');
    return undefined;
  }

  /** @param {number} fd */
  fdatasyncSync(fd) {
    this.requireFd(fd, 'fdatasync');
    return undefined;
  }

  /**
   * @param {FileNode} node
   * @param {number} size
   */
  grow(node, size) {
    if (node.data.length >= size) return;
    const next = new ByteBuffer(size);
    next.set(node.data, 0);
    node.data = next;
  }

  /**
   * @param {number} fd
   * @param {string|Uint8Array} buffer
   * @param {number} [offsetOrPosition]
   * @param {number|string} [lengthOrEncoding]
   * @param {number|null} [position]
   * @returns {number}
   */
  writeSync(fd, buffer, offsetOrPosition, lengthOrEncoding, position) {
    const record = this.requireFd(fd, 'write');
    if (!record.writable) throw fsError('EBADF', 'write', String(fd));

    /** @type {Uint8Array} */
    let bytes;
    let offset;
    let length;
    let pos;
    if (typeof buffer === 'string') {
      const encoding = typeof lengthOrEncoding === 'string' ? lengthOrEncoding : 'utf8';
      bytes = ByteBuffer.from(buffer, encoding);
      offset = 0;
      length = bytes.length;
      pos = typeof offsetOrPosition === 'number' ? offsetOrPosition : null;
    } else {
      bytes = buffer;
      offset = offsetOrPosition ?? 0;
      length = typeof lengthOrEncoding === 'number' ? lengthOrEncoding : bytes.length - offset;
      pos = position ?? null;
    }

    const node = record.node;
    const start = record.append ? node.data.length : (pos ?? record.position);
    if (start < 0 || offset < 0 || length < 0) throw fsError('EINVAL', 'write', String(fd));
    const end = start + length;
    this.grow(node, end);
    node.data.set(bytes.subarray(offset, offset + length), start);
    node.mtimeMs = Date.now();
    node.ctimeMs = node.mtimeMs;
    record.position = end;
    return length;
  }

  /**
   * @param {number} fd
   * @param {Uint8Array} buffer
   * @param {number} [offset]
   * @param {number} [length]
   * @param {number|null} [position]
   * @returns {number}
   */
  readSync(fd, buffer, offset = 0, length, position = null) {
    const record = this.requireFd(fd, 'read');
    if (!record.readable) throw fsError('EBADF', 'read', String(fd));
    const node = record.node;
    const start = position ?? record.position;
    if (start >= node.data.length) {
      record.position = start;
      return 0;
    }
    const count = Math.min(length ?? (buffer.length - offset), node.data.length - start);
    buffer.set(node.data.subarray(start, start + count), offset);
    record.position = start + count;
    return count;
  }

  /** @param {number} fd @param {number} [len] */
  ftruncateSync(fd, len = 0) {
    const record = this.requireFd(fd, 'ftruncate');
    if (!record.writable) throw fsError('EBADF', 'ftruncate', String(fd));
    const next = new ByteBuffer(Math.max(0, len | 0));
    next.set(record.node.data.subarray(0, Math.min(record.node.data.length, next.length)), 0);
    record.node.data = next;
    record.node.mtimeMs = Date.now();
    record.node.ctimeMs = record.node.mtimeMs;
    return undefined;
  }

  /**
   * @param {string} path
   * @param {number} [len]
   */
  truncateSync(path, len = 0) {
    const node = this.requireNode(path, 'truncate', true);
    if (node.kind !== 'file') throw fsError('EISDIR', 'truncate', path);
    const next = new ByteBuffer(Math.max(0, Number(len) | 0));
    next.set(node.data.subarray(0, Math.min(node.data.length, next.length)), 0);
    node.data = next;
    node.mtimeMs = Date.now();
    node.ctimeMs = node.mtimeMs;
    return undefined;
  }

  /**
   * A hard link is another name for the same byte extent, so both paths share
   * the node. Removing either name leaves the other intact.
   * @param {string} oldPath
   * @param {string} newPath
   */
  linkSync(oldPath, newPath) {
    const source = this.requireNode(oldPath, 'link', true);
    if (source.kind === 'dir') throw fsError('EPERM', 'link', oldPath);
    const target = this.absolute(newPath);
    if (this.nodes.has(target)) throw fsError('EEXIST', 'link', newPath);
    this.requireDir(dirname(target), 'link');
    this.nodes.set(target, source);
    const parent = this.nodes.get(dirname(target));
    if (parent && parent.kind === 'dir') parent.children.add(basename(target));
    return undefined;
  }

  /**
   * @param {string} path
   * @param {number|Date} atime
   * @param {number|Date} [mtime]
   */
  utimesSync(path, atime, mtime = atime) {
    const node = this.requireNode(path, 'utimes', true);
    const toMs = (value) => (value instanceof Date ? value.getTime() : Number(value) * 1000);
    node.atimeMs = toMs(atime);
    node.mtimeMs = toMs(mtime);
    node.ctimeMs = Date.now();
    return undefined;
  }

  /**
   * Minimal read stream over an in-memory file. Chunks are delivered when a
   * `data` listener is attached; there is no timer or thread pool to schedule
   * them behind the caller's back.
   * @param {string} path
   * @param {{encoding?: string}|string} [options]
   */
  createReadStream(path, options = {}) {
    const opts = typeof options === 'string' ? { encoding: options } : options || {};
    let bytes;
    let failure = null;
    try {
      bytes = this.readFileSync(path);
    } catch (err) {
      failure = err;
    }
    /** @type {Map<string, Function[]>} */
    const listeners = new Map();
    const emit = (name, value) => {
      for (const fn of listeners.get(name) || []) fn(value);
    };
    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      if (failure) {
        emit('error', failure);
        return;
      }
      const chunk = opts.encoding ? bytes.toString(opts.encoding) : bytes;
      emit('data', chunk);
      emit('end');
      emit('close');
    };
    const stream = {
      readable: true,
      destroyed: false,
      on(name, fn) {
        const list = listeners.get(name);
        if (list) list.push(fn);
        else listeners.set(name, [fn]);
        if (name === 'data' || name === 'readable' || name === 'end') start();
        return stream;
      },
      once(name, fn) {
        const wrapper = (value) => {
          stream.off(name, wrapper);
          fn(value);
        };
        return stream.on(name, wrapper);
      },
      off(name, fn) {
        const list = listeners.get(name);
        if (list) {
          const index = list.indexOf(fn);
          if (index >= 0) list.splice(index, 1);
        }
        return stream;
      },
      removeListener(name, fn) { return stream.off(name, fn); },
      pause() { return stream; },
      resume() { start(); return stream; },
      destroy(err) {
        stream.destroyed = true;
        if (err) emit('error', err);
        return stream;
      },
      pipe(dest) {
        stream.on('data', (chunk) => {
          if (dest && typeof dest.write === 'function') dest.write(chunk);
        });
        stream.on('end', () => {
          if (dest && typeof dest.end === 'function') dest.end();
        });
        return dest;
      },
    };
    return stream;
  }

  /**
   * Minimal write stream: every write appends to the file immediately.
   * @param {string} path
   * @param {{encoding?: string, flags?: string, mode?: number}|string} [options]
   */
  createWriteStream(path, options = {}) {
    const opts = typeof options === 'string' ? { encoding: options } : options || {};
    const flag = opts.flags || 'w';
    const mode = opts.mode;
    this.writeFileSync(path, new ByteBuffer(0), { flag, mode });
    /** @type {Map<string, Function[]>} */
    const listeners = new Map();
    const emit = (name, value) => {
      for (const fn of listeners.get(name) || []) fn(value);
    };
    const stream = {
      writable: true,
      destroyed: false,
      on(name, fn) {
        const list = listeners.get(name);
        if (list) list.push(fn);
        else listeners.set(name, [fn]);
        return stream;
      },
      once(name, fn) {
        const wrapper = (value) => {
          stream.off(name, wrapper);
          fn(value);
        };
        return stream.on(name, wrapper);
      },
      off(name, fn) {
        const list = listeners.get(name);
        if (list) {
          const index = list.indexOf(fn);
          if (index >= 0) list.splice(index, 1);
        }
        return stream;
      },
      removeListener(name, fn) { return stream.off(name, fn); },
      write(chunk) {
        if (stream.destroyed) return false;
        this.appendFileSync(path, chunk, { encoding: opts.encoding });
        return true;
      },
      end(chunk) {
        if (chunk !== undefined && chunk !== null) stream.write(chunk);
        emit('finish');
        emit('close');
        return stream;
      },
      destroy(err) {
        stream.destroyed = true;
        if (err) emit('error', err);
        return stream;
      },
    };
    return stream;
  }

  /** @returns {Record<string, Function>} */
  _promiseSurface() {
    const wrap = (name) => (...args) => {
      try {
        return Promise.resolve(this[name](...args));
      } catch (err) {
        return Promise.reject(err);
      }
    };
    return {
      readFile: wrap('readFileSync'),
      writeFile: wrap('writeFileSync'),
      appendFile: wrap('appendFileSync'),
      readdir: wrap('readdirSync'),
      mkdir: wrap('mkdirSync'),
      rm: wrap('rmSync'),
      unlink: wrap('unlinkSync'),
      rmdir: wrap('rmdirSync'),
      rename: wrap('renameSync'),
      copyFile: wrap('copyFileSync'),
      stat: wrap('statSync'),
      lstat: wrap('lstatSync'),
      chmod: wrap('chmodSync'),
      realpath: wrap('realpathSync'),
      readlink: wrap('readlinkSync'),
      symlink: wrap('symlinkSync'),
      access: wrap('accessSync'),
      open: wrap('openSync'),
      close: wrap('closeSync'),
      truncate: wrap('truncateSync'),
      utimes: wrap('utimesSync'),
      link: wrap('linkSync'),
      mkdtemp: wrap('mkdtempSync'),
    };
  }
}

/**
 * Create an in-memory filesystem.
 *
 * @param {ConstructorParameters<typeof MemoryFileSystem>[0]} [options]
 * @returns {MemoryFileSystem}
 */
export function createMemoryFs(options = {}) {
  return new MemoryFileSystem(options);
}

/** Alias that makes the VFS role explicit at call sites. */
export const createVfs = createMemoryFs;

export { MemoryFileSystem as VirtualFileSystem };
