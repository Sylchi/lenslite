/**
 * Bounded, provenance-recording filesystem reader for sysprobe.
 *
 * The probe treats the filesystem as a set of independent observations: a
 * missing `/proc` entry on Windows is not an error, and a permission denial is
 * a fact worth reporting. Every access goes through this reader so the report
 * can say which sources were available.
 */

import { join } from '../platform/path.js';

/**
 * @typedef {Object} ProbeFs
 * @property {(p: string, opts?: any) => any} readFileSync
 * @property {(p: string, opts?: any) => any} readdirSync
 * @property {(p: string, opts?: any) => any} statSync
 * @property {(p: string, opts?: any) => any} [lstatSync]
 * @property {(p: string) => any} [readlinkSync]
 * @property {(...args: any[]) => any} [openSync]
 * @property {(...args: any[]) => any} [readSync]
 * @property {(...args: any[]) => any} [closeSync]
 * @property {(p: string) => any} [statfsSync]
 */

const DEFAULT_MAX_BYTES = 1 << 20;
const DEFAULT_MAX_ENTRIES = 4096;
const MAX_PROVENANCE = 512;

export class ProbeReader {
  /**
   * @param {ProbeFs} fs
   * @param {{maxBytes?: number, maxEntries?: number, remap?: (p: string) => string,
   *          displayPath?: (p: string) => string}} [opts]
   */
  constructor(fs, opts = {}) {
    this.fs = fs;
    this.maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.remap = opts.remap || ((p) => p);
    this.displayPath = opts.displayPath || ((p) => p);
    /** @type {{id: string, path: string|null, status: string, detail?: string}[]} */
    this.sources = [];
    /** @type {Set<string>} */
    this.seen = new Set();
    this.counts = { ok: 0, missing: 0, error: 0, skipped: 0 };
    this.overflow = 0;
    this.bytes = 0;
  }

  /** @param {string} path */
  absolute(path) {
    return this.remap(String(path));
  }

  /**
   * Record one observation. Repeated paths are collapsed so a report does not
   * grow with every field read from the same file.
   * @param {string} path @param {string} status @param {string} [detail]
   */
  note(path, status, detail) {
    this.counts[status] = (this.counts[status] || 0) + 1;
    if (this.seen.has(path)) return;
    this.seen.add(path);
    if (this.sources.length >= MAX_PROVENANCE) {
      this.overflow++;
      return;
    }
    const shown = this.displayPath(path);
    this.sources.push({ id: shown, path: shown, status, ...(detail ? { detail } : {}) });
  }

  /** Record a non-path source (the Node `os` module, environment variables). */
  source(id, status = 'ok', detail) {
    this.counts[status] = (this.counts[status] || 0) + 1;
    if (this.seen.has(`@${id}`)) return;
    this.seen.add(`@${id}`);
    if (this.sources.length >= MAX_PROVENANCE) {
      this.overflow++;
      return;
    }
    this.sources.push({ id, path: null, status, ...(detail ? { detail } : {}) });
  }

  /**
   * Read a UTF-8 text file. Returns null when the source is absent or
   * unreadable; the reason is recorded in provenance.
   * @param {string} path
   * @param {{maxBytes?: number, tail?: number}} [opts]
   * @returns {string|null}
   */
  text(path, opts = {}) {
    const real = this.absolute(path);
    const limit = opts.maxBytes ?? this.maxBytes;
    const tail = opts.tail ?? 0;
    try {
      const stat = this.fs.statSync(real);
      const size = Number(stat?.size) || 0;
      if (size > limit && tail && typeof this.fs.openSync === 'function') {
        const fd = this.fs.openSync(real, 'r');
        try {
          const length = Math.min(tail, size);
          const buffer = Buffer.alloc(length);
          const read = this.fs.readSync(fd, buffer, 0, length, size - length);
          this.bytes += Number(read) || 0;
          const text = buffer.subarray(0, Number(read) || 0).toString('utf8');
          this.note(real, 'ok', `tail ${length} B`);
          return text;
        } finally {
          this.fs.closeSync?.(fd);
        }
      }
      const raw = this.fs.readFileSync(real);
      const text = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
      const clipped = text.length > limit ? text.slice(0, limit) : text;
      this.bytes += Buffer.byteLength(clipped, 'utf8');
      this.note(real, 'ok');
      return clipped;
    } catch (error) {
      this.fail(real, error);
      return null;
    }
  }

  /** @param {string} path */
  json(path) {
    const text = this.text(path);
    if (text === null) return null;
    try {
      return JSON.parse(text);
    } catch {
      this.note(path, 'error', 'invalid JSON');
      return null;
    }
  }

  /**
   * List a directory as `{name, path, isDirectory, isFile, isSymbolicLink}`.
   * Returns null when the directory cannot be read.
   * @param {string} path
   * @returns {Promise<null>|Array<{name: string, path: string, isDirectory: boolean, isFile: boolean, isSymbolicLink: boolean}>|null}
   */
  list(path) {
    const real = this.absolute(path);
    let entries;
    try {
      entries = this.fs.readdirSync(real, { withFileTypes: true });
    } catch (error) {
      // A filesystem adapter without `withFileTypes` still returns names.
      try {
        const names = this.fs.readdirSync(real);
        entries = names.map((name) => ({
          name: String(name),
          isDirectory: () => false,
          isFile: () => false,
          isSymbolicLink: () => false,
        }));
      } catch {
        this.fail(real, error);
        return null;
      }
    }
    const out = [];
    for (const entry of entries) {
      if (out.length >= this.maxEntries) break;
      const name = typeof entry === 'string' ? entry : entry.name;
      out.push({
        name,
        path: join(real, name),
        isDirectory: typeof entry?.isDirectory === 'function' ? entry.isDirectory() : false,
        isFile: typeof entry?.isFile === 'function' ? entry.isFile() : false,
        isSymbolicLink: typeof entry?.isSymbolicLink === 'function' ? entry.isSymbolicLink() : false,
      });
    }
    this.note(real, 'ok', `${out.length} entries`);
    return out;
  }

  /**
   * Names only, which is all the probe needs for repositories and driver
   * stores.
   * @param {string} path
   * @returns {string[]|null}
   */
  names(path) {
    const entries = this.list(path);
    if (!entries) return null;
    return entries.map((entry) => entry.name);
  }

  /** @param {string} path */
  link(path) {
    const real = this.absolute(path);
    if (!this.fs.readlinkSync) return null;
    try {
      const target = this.fs.readlinkSync(real);
      this.note(real, 'ok');
      return String(target);
    } catch (error) {
      this.fail(real, error);
      return null;
    }
  }

  /** @param {string} path */
  stat(path) {
    const real = this.absolute(path);
    try {
      const stat = this.fs.statSync(real);
      this.note(real, 'ok');
      return stat;
    } catch (error) {
      this.fail(real, error);
      return null;
    }
  }

  /** @param {string} path */
  exists(path) {
    return this.stat(path) !== null;
  }

  /** Capacity of the filesystem holding `path`, when the adapter supports it. */
  statfs(path) {
    const real = this.absolute(path);
    if (typeof this.fs.statfsSync !== 'function') return null;
    try {
      const fs = this.fs.statfsSync(real);
      this.note(real, 'ok');
      return {
        blockSize: Number(fs.bsize) || 0,
        blocks: Number(fs.blocks) || 0,
        freeBlocks: Number(fs.bfree) || 0,
        availableBlocks: Number(fs.bavail) || 0,
        files: Number(fs.files) || 0,
        freeFiles: Number(fs.ffree) || 0,
      };
    } catch (error) {
      this.fail(real, error);
      return null;
    }
  }

  /** @param {string} real @param {any} error */
  fail(real, error) {
    const code = error && (error.code || error.errno);
    if (code === 'ENOENT' || code === 'ENOTDIR') this.note(real, 'missing');
    else this.note(real, 'error', code ? String(code) : 'unreadable');
  }

  /** Final provenance block for the report. */
  finish() {
    return {
      sources: this.sources,
      omittedSources: this.overflow,
      counts: { ...this.counts },
      bytesRead: this.bytes,
    };
  }
}
