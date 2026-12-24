/**
 * Disk-backed overlay over the owned in-memory filesystem.
 *
 * The compiler is written against a synchronous file contract. This class
 * keeps every path, byte extent, handle and directory in `MemoryFileSystem`
 * (the owned implementation) and uses the embedding device only for the two
 * things the language cannot compute:
 *
 *   - loading a path that is not in the in-memory tree yet;
 *   - persisting a path that was written.
 *
 * Reads hydrate on demand and stay in memory. Writes update the in-memory node
 * first, then mirror the finished bytes to the device, so a caller that never
 * names a native bridge still gets a complete working filesystem.
 *
 * The bridge is a plain object with synchronous methods:
 *
 *   stat(path, follow) -> {kind,size,mode,mtimeMs}|null
 *   readdir(path)      -> [{name,kind,size,mode,mtimeMs}]|null
 *   readFile(path)     -> Uint8Array|null
 *   writeFile(path, bytes, mode)
 *   appendFile(path, bytes, mode)
 *   mkdir(path, mode, recursive)
 *   unlink(path) / rmdir(path) / rm(path, recursive)
 *   rename(oldPath, newPath) / copyFile(oldPath, newPath)
 *   chmod(path, mode) / symlink(target, path) / readlink(path)
 *   realpath(path) / utimes(path, atimeMs, mtimeMs)
 *   truncate(path, len) / link(oldPath, newPath)
 *   mkdtemp(prefix) -> string
 *   cwd() -> string / chdir(path)
 */

import { ByteBuffer } from '../platform/buffer.js';
import { posix } from '../platform/path.js';
import { MemoryFileSystem, constants, fsError } from '../vfs/memory.js';

const { basename, dirname, join } = posix;

const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;
const FILE_MODE = 0o644;
const DIR_MODE = 0o755;

/** @param {number} mode */
function kindOf(mode) {
  if ((mode & 0o170000) === S_IFDIR) return 'dir';
  if ((mode & 0o170000) === S_IFLNK) return 'symlink';
  return 'file';
}

export class OverlayFileSystem extends MemoryFileSystem {
  /**
   * @param {{bridge?: any, cwd?: string}} [options]
   */
  constructor(options = {}) {
    super(options);
    /** @type {any} */
    this.bridge = options.bridge || null;
    /** Paths whose content is known to be on the device but not here yet. */
    this._lazy = new Set();
    /** Directories whose child list has not been read from the device. */
    this._lazyDirs = new Set();
    if (this.bridge) {
      // The root exists in the owned tree by construction, but its children
      // live on the device until the first readdir.
      this._lazyDirs.add('/');
      try {
        const cwd = this.bridge.cwd();
        if (typeof cwd === 'string' && cwd) {
          this.cwdPath = this.absolute(cwd);
          this._lazyDirs.add(this.cwdPath);
        }
      } catch {
        // A bridge without a working directory still serves absolute paths.
      }
    }
  }

  get isDiskBacked() {
    return !!this.bridge;
  }

  /* -------------------------------------------------------- hydration -- */

  /** @param {string} path */
  ensureParents(path) {
    if (path === '/' || this.nodes.has(path)) return;
    const parent = dirname(path);
    if (parent !== path && !this.nodes.has(parent)) this.ensureParents(parent);
    const node = this.nodes.get(parent);
    if (node && node.kind === 'dir') this.addDir(path, DIR_MODE);
  }

  /** @param {string} path @param {any} info */
  seedStat(path, info) {
    if (this.nodes.has(path) && !this._lazy.has(path)) return;
    this.ensureParents(dirname(path));
    const kind = info.kind || kindOf(info.mode || 0);
    const mode = info.mode || (kind === 'dir' ? S_IFDIR | DIR_MODE
      : kind === 'symlink' ? S_IFLNK | 0o777 : S_IFREG | FILE_MODE);
    const mtimeMs = Number(info.mtimeMs) || Date.now();
    if (kind === 'dir') {
      if (!this.nodes.has(path)) {
        this.addDir(path, mode & 0o7777);
        this._lazyDirs.add(path);
      }
      return;
    }
    if (kind === 'symlink') {
      let target = '';
      try {
        target = this.bridge ? String(this.bridge.readlink(path)) : '';
      } catch {
        target = '';
      }
      this.nodes.set(path, {
        kind: 'symlink', target, mode: S_IFLNK | (mode & 0o7777),
        mtimeMs, ctimeMs: mtimeMs, ino: this.nextIno++,
      });
      const parent = this.nodes.get(dirname(path));
      if (parent && parent.kind === 'dir') parent.children.add(basename(path));
      return;
    }
    const data = this.bridge ? this.bridge.readFile(path) : null;
    this.nodes.set(path, {
      kind: 'file',
      data: data ? ByteBuffer.from(data) : new ByteBuffer(0),
      mode: S_IFREG | (mode & 0o7777),
      mtimeMs, ctimeMs: mtimeMs, ino: this.nextIno++,
    });
    if (!data) this._lazy.add(path);
    const parent = this.nodes.get(dirname(path));
    if (parent && parent.kind === 'dir') parent.children.add(basename(path));
  }

  /** @param {string} path @param {boolean} [follow] */
  hydrate(path, follow = true) {
    if (!this.bridge) return;
    const abs = this.absolute(path);
    if (this.nodes.has(abs) && !this._lazy.has(abs)) return;
    /** @type {any} */
    let info = null;
    try {
      info = this.bridge.stat(abs, follow);
    } catch {
      info = null;
    }
    if (!info) return;
    this.seedStat(abs, info);
  }

  /** Make the parent directory visible in the owned tree before a create. */
  _ensureParent(path) {
    const abs = this.absolute(path);
    const parent = dirname(abs);
    if (this.nodes.has(parent)) return;
    this.hydrate(parent, true);
    if (!this.nodes.has(parent)) {
      try {
        this.mkdirSync(parent, { recursive: true });
      } catch {
        // The create below reports the real failure.
      }
    }
  }

  /** @param {string} path */
  hydrateDir(path) {
    if (!this.bridge) return;
    const abs = this.absolute(path);
    if (this.nodes.has(abs) && !this._lazyDirs.has(abs)) return;
    let entries = null;
    try {
      entries = this.bridge.readdir(abs);
    } catch {
      entries = null;
    }
    if (!Array.isArray(entries)) return;
    if (!this.nodes.has(abs)) this.ensureParents(abs);
    if (!this.nodes.has(abs)) this.addDir(abs, DIR_MODE);
    this._lazyDirs.delete(abs);
    for (const entry of entries) {
      const child = join(abs, entry.name);
      if (this.nodes.has(child)) continue;
      this.seedStat(child, entry);
    }
  }

  /* ------------------------------------------------------------- read -- */

  /** @param {string|number} path @param {any} [options] */
  readFileSync(path, options = {}) {
    if (typeof path !== 'number') this.hydrate(path, true);
    return super.readFileSync(path, options);
  }

  /** @param {string} path @param {any} [options] */
  readdirSync(path, options = {}) {
    this.hydrateDir(path);
    return super.readdirSync(path, options);
  }

  /** @param {string} path @param {any} [options] */
  statSync(path, options = {}) {
    try {
      return super.statSync(path, options);
    } catch (err) {
      if (!this.bridge) throw err;
      this.hydrate(path, true);
      return super.statSync(path, options);
    }
  }

  /** @param {string} path @param {any} [options] */
  lstatSync(path, options = {}) {
    try {
      return super.lstatSync(path, options);
    } catch (err) {
      if (!this.bridge) throw err;
      this.hydrate(path, false);
      return super.lstatSync(path, options);
    }
  }

  /** @param {string} path */
  existsSync(path) {
    if (super.existsSync(path)) return true;
    if (!this.bridge) return false;
    try {
      return !!this.bridge.stat(this.absolute(path), true);
    } catch {
      return false;
    }
  }

  /** @param {string} path @param {number} [mode] */
  accessSync(path, mode) {
    this.hydrate(path, true);
    return super.accessSync(path, mode);
  }

  /** @param {string} path */
  readlinkSync(path) {
    try {
      return super.readlinkSync(path);
    } catch (err) {
      if (!this.bridge) throw err;
      this.hydrate(path, false);
      return super.readlinkSync(path);
    }
  }

  /** @param {string} path */
  realpathSync(path) {
    try {
      return super.realpathSync(path);
    } catch (err) {
      if (this.bridge) {
        try {
          return String(this.bridge.realpath(this.absolute(path)));
        } catch {
          // Report the in-memory failure below.
        }
      }
      throw err;
    }
  }

  /** @param {string} path @param {any} [flags] @param {number} [mode] */
  openSync(path, flags = 'r', mode = FILE_MODE) {
    try {
      this.hydrate(path, true);
    } catch {
      // `openSync` decides whether a missing path may be created.
    }
    const text = typeof flags === 'string' ? flags : '';
    const numeric = typeof flags === 'number' ? flags : 0;
    const creates = text.startsWith('w') || text.startsWith('a') || text.includes('+') ||
      !!(numeric & constants.O_CREAT);
    if (creates) this._ensureParent(path);
    return super.openSync(path, flags, mode);
  }

  /** @param {number} fd */
  closeSync(fd) {
    const record = this.fds.get(fd);
    if (record && record.writable && this.bridge) {
      this._mirrorWrite(record.path, record.node.data, record.node.mode & 0o7777);
    }
    return super.closeSync(fd);
  }

  /** @param {number} fd */
  fsyncSync(fd) {
    const record = this.requireFd(fd, 'fsync');
    if (record.writable && this.bridge) {
      this._mirrorWrite(record.path, record.node.data, record.node.mode & 0o7777);
    }
    return super.fsyncSync(fd);
  }

  /* ------------------------------------------------------------ write -- */

  /** @param {string} path @param {any} data @param {any} [options] */
  writeFileSync(path, data, options = {}) {
    this._ensureParent(path);
    const result = super.writeFileSync(path, data, options);
    if (this.bridge) {
      const abs = this.absolute(path);
      const node = this.nodes.get(abs);
      const mode = node ? node.mode & 0o7777 : FILE_MODE;
      this._mirrorWrite(abs, super.readFileSync(abs), mode);
    }
    return result;
  }

  /** @param {string} path @param {any} data @param {any} [options] */
  appendFileSync(path, data, options = {}) {
    const result = super.appendFileSync(path, data, options);
    if (this.bridge) {
      const abs = this.absolute(path);
      const text = super.readFileSync(abs);
      this._mirrorAppend(abs, text);
    }
    return result;
  }

  /** @param {string} path @param {any} [options] */
  mkdirSync(path, options = {}) {
    const result = super.mkdirSync(path, options);
    if (this.bridge) {
      const mode = options && typeof options === 'object' ? options.mode ?? DIR_MODE : DIR_MODE;
      const recursive = !!(options && typeof options === 'object' && options.recursive);
      try {
        this.bridge.mkdir(this.absolute(path), mode, recursive);
      } catch {
        // The in-memory tree already accepted the operation.
      }
    }
    return result;
  }

  /** @param {string} path */
  unlinkSync(path) {
    const result = super.unlinkSync(path);
    if (this.bridge) this._ignore(() => this.bridge.unlink(this.absolute(path)));
    return result;
  }

  /** @param {string} path @param {any} [options] */
  rmdirSync(path, options = {}) {
    const result = super.rmdirSync(path, options);
    if (this.bridge) this._ignore(() => this.bridge.rmdir(this.absolute(path)));
    return result;
  }

  /** @param {string} path @param {any} [options] */
  rmSync(path, options = {}) {
    const result = super.rmSync(path, options);
    if (this.bridge) {
      const recursive = !!(options && typeof options === 'object' && options.recursive);
      this._ignore(() => this.bridge.rm(this.absolute(path), recursive));
    }
    return result;
  }

  /** @param {string} oldPath @param {string} newPath */
  renameSync(oldPath, newPath) {
    const result = super.renameSync(oldPath, newPath);
    if (this.bridge) this._ignore(() => this.bridge.rename(this.absolute(oldPath), this.absolute(newPath)));
    return result;
  }

  /** @param {string} source @param {string} target @param {number} [mode] */
  copyFileSync(source, target, mode = 0) {
    this.hydrate(source, true);
    const data = this.readFileSync(source);
    this.writeFileSync(target, data, { mode: this.statSync(source).mode & 0o7777 });
    if (this.bridge) this._ignore(() => this.bridge.copyFile(this.absolute(source), this.absolute(target)));
    return undefined;
  }

  /** @param {string} path @param {number} mode */
  chmodSync(path, mode) {
    this.hydrate(path, true);
    const result = super.chmodSync(path, mode);
    if (this.bridge) this._ignore(() => this.bridge.chmod(this.absolute(path), mode));
    return result;
  }

  /** @param {string} path @param {number} mode */
  lchmodSync(path, mode) {
    this.hydrate(path, false);
    const result = super.lchmodSync(path, mode);
    if (this.bridge) this._ignore(() => this.bridge.chmod(this.absolute(path), mode));
    return result;
  }

  /** @param {string} target @param {string} path @param {string} [type] */
  symlinkSync(target, path, type = 'file') {
    const result = super.symlinkSync(target, path, type);
    if (this.bridge) this._ignore(() => this.bridge.symlink(target, this.absolute(path)));
    return result;
  }

  /** @param {string} path @param {number} [len] */
  truncateSync(path, len = 0) {
    this.hydrate(path, true);
    const result = super.truncateSync(path, len);
    if (this.bridge) this._ignore(() => this.bridge.truncate(this.absolute(path), len));
    return result;
  }

  /** @param {string} path @param {any} atime @param {any} [mtime] */
  utimesSync(path, atime, mtime = atime) {
    this.hydrate(path, true);
    const result = super.utimesSync(path, atime, mtime);
    if (this.bridge) {
      const ms = (value) => (value instanceof Date ? value.getTime() : Number(value) * 1000);
      this._ignore(() => this.bridge.utimes(this.absolute(path), ms(atime), ms(mtime)));
    }
    return result;
  }

  /** @param {string} oldPath @param {string} newPath */
  linkSync(oldPath, newPath) {
    const result = super.linkSync(oldPath, newPath);
    if (this.bridge) this._ignore(() => this.bridge.link(this.absolute(oldPath), this.absolute(newPath)));
    return result;
  }

  /** @param {string} prefix @param {any} [options] */
  mkdtempSync(prefix, options = {}) {
    const result = super.mkdtempSync(prefix, options);
    if (this.bridge) {
      const mode = options && typeof options === 'object' ? options.mode ?? 0o700 : 0o700;
      this._ignore(() => this.bridge.mkdir(result, mode, false));
    }
    return result;
  }

  /* ----------------------------------------------------------- helpers -- */

  /** @param {() => void} op */
  _ignore(op) {
    try {
      op();
    } catch {
      // The owned tree is authoritative; a device that refuses a mirror does
      // not invalidate the in-memory result.
    }
  }

  /** @param {string} abs @param {Uint8Array} data @param {number} mode */
  _mirrorWrite(abs, data, mode) {
    if (!this.bridge) return;
    try {
      this.bridge.mkdir(dirname(abs), DIR_MODE, true);
    } catch {
      // Parent already exists or the device creates it itself.
    }
    this.bridge.writeFile(abs, data, mode);
  }

  /** @param {string} abs @param {Uint8Array} data */
  _mirrorAppend(abs, data) {
    if (!this.bridge) return;
    if (typeof this.bridge.appendFile === 'function') {
      this.bridge.appendFile(abs, data, FILE_MODE);
      return;
    }
    this.bridge.writeFile(abs, data, FILE_MODE);
  }
}

/**
 * @param {{bridge?: any, cwd?: string}} [options]
 * @returns {OverlayFileSystem}
 */
export function createOverlayFs(options = {}) {
  return new OverlayFileSystem(options);
}
