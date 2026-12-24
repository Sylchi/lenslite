/**
 * Virtual filesystem entry point.
 *
 * `createMemoryFs()` is the reference implementation of the file contract:
 * namespace, directories, handles, offsets and byte storage are owned data.
 * It is not a test fixture and not a stand-in for "real I/O" — it is what a
 * file is once you separate the byte extent from durable storage.
 *
 * `lib/platform/fs.ms` is the machine boundary: it binds the same operations to
 * the firmware namespace and a real descriptor. Browser and in-memory builds
 * import this barrel only; `lib/vfs/node.ms` and the disk adapter stay out of it.
 */

export {
  Dirent,
  MemoryFileSystem,
  Stats,
  VirtualFileSystem,
  constants,
  createMemoryFs,
  createVfs,
} from './memory.js';
