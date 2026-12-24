/**
 * Pure-JS file type registry and classifier.
 *
 * A file type is described by three independent facts:
 *
 *   - the filename extensions conventionally used for it,
 *   - its IANA media type,
 *   - one or more byte signatures found at a fixed offset.
 *
 * The classifier can therefore answer three different questions: what does the
 * name claim, what does the header prove, and do the two agree. When they do
 * not agree the header wins, but the extension match is still reported so a
 * caller can warn about a misleading name.
 *
 * The registry contains no platform or filesystem dependency. Entries are data;
 * `registerFileType` exists so an application can add private formats without
 * patching a switch statement.
 */

import { toBytes } from './bytes.js';

/** @typedef {{hex?: string, ascii?: string, offset?: number, mask?: string, validate?: (data: Uint8Array) => boolean}} Magic */
/** @typedef {{id: string, name: string, kind: string, extensions?: string[], mime?: string, mimeTypes?: string[], magic?: Magic[], priority?: number}} FileType */

function hexBytes(hex) {
  const source = String(hex).replace(/\s+/g, '');
  if (source.length % 2 !== 0) throw new Error('filetypes: odd hex signature');
  const out = new Uint8Array(source.length / 2);
  for (let i = 0; i < out.length; i++) {
    const byte = Number.parseInt(source.slice(i * 2, i * 2 + 2), 16);
    if (!Number.isFinite(byte)) throw new Error('filetypes: invalid hex signature');
    out[i] = byte;
  }
  return out;
}

function asciiBytes(text) {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

function signature(magic) {
  const offset = magic.offset | 0;
  let bytes;
  let mask = null;
  if (magic.hex != null) bytes = hexBytes(magic.hex);
  else if (magic.ascii != null) bytes = asciiBytes(magic.ascii);
  else throw new Error('filetypes: signature needs hex or ascii');
  if (magic.mask != null) {
    mask = hexBytes(magic.mask);
    if (mask.length !== bytes.length) throw new Error('filetypes: signature mask length mismatch');
  }
  return { offset, bytes, mask, validate: magic.validate || null };
}

function normalizeExtensions(extensions) {
  const out = [];
  for (const extension of extensions || []) {
    const clean = String(extension).toLowerCase().replace(/^\./, '');
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

function freezeType(definition) {
  const extensions = normalizeExtensions(definition.extensions);
  const mimeTypes = definition.mimeTypes
    ? definition.mimeTypes.map(String)
    : (definition.mime ? [String(definition.mime)] : []);
  const magic = (definition.magic || []).map(signature);
  return Object.freeze({
    id: String(definition.id),
    name: String(definition.name || definition.id),
    kind: String(definition.kind || 'data'),
    extensions: Object.freeze(extensions),
    mimeTypes: Object.freeze(mimeTypes),
    mime: mimeTypes[0] || 'application/octet-stream',
    magic: Object.freeze(magic),
    priority: Number.isFinite(definition.priority) ? definition.priority : 0,
  });
}

/** @param {number} length @param {number} limit @param {number} [step] */
function maskBytes(length, limit, step = 1) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = i < limit ? 0xff : 0x00;
  return out;
}

function readU32LE(data, offset) {
  return (data[offset] | (data[offset + 1] << 8) | (data[offset + 2] << 16) |
    (data[offset + 3] << 24)) >>> 0;
}

function readU32BE(data, offset) {
  return ((data[offset] << 24) | (data[offset + 1] << 16) | (data[offset + 2] << 8) |
    data[offset + 3]) >>> 0;
}

function isPe(data) {
  if (data.length < 0x40 || data[0] !== 0x4d || data[1] !== 0x5a) return false;
  const peOffset = readU32LE(data, 0x3c);
  return peOffset + 4 <= data.length && data[peOffset] === 0x50 &&
    data[peOffset + 1] === 0x45 && data[peOffset + 2] === 0 && data[peOffset + 3] === 0;
}

function isFatMachO(data) {
  if (data.length < 8) return false;
  const magic = readU32BE(data, 0);
  if (magic !== 0xcafebabe && magic !== 0xbebafeca) return false;
  // Java class files share CAFEBABE. A class file has a small major/minor
  // version and a constant-pool count, while a fat Mach-O starts with a
  // plausible architecture count (1..64).
  if (magic === 0xcafebabe) {
    const count = readU32BE(data, 4);
    return count >= 1 && count <= 64;
  }
  return true;
}

function isJavaClass(data) {
  if (data.length < 10 || data[0] !== 0xca || data[1] !== 0xfe ||
    data[2] !== 0xba || data[3] !== 0xbe) return false;
  const major = (data[6] << 8) | data[7];
  return major >= 45 && major <= 100;
}

function isText(data) {
  if (data.length === 0) return false;
  let printable = 0;
  const sample = data.length < 4096 ? data.length : 4096;
  for (let i = 0; i < sample; i++) {
    const byte = data[i];
    if (byte === 0) return false;
    if (byte === 9 || byte === 10 || byte === 13 ||
      (byte >= 32 && byte !== 127)) printable++;
  }
  return printable * 20 >= sample * 19;
}

function startsWithText(data, text, offset = 0) {
  if (data.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (data[offset + i] !== (text.charCodeAt(i) & 0xff)) return false;
  }
  return true;
}

function hasAscii(data, text, offset) {
  return startsWithText(data, text, offset);
}

/** The built-in format table. Kept as data; see `createFileTypeRegistry`. */
export const FILE_TYPES = Object.freeze([
  {
    id: 'pdf', name: 'PDF document', kind: 'document', extensions: ['pdf'],
    mime: 'application/pdf', priority: 90,
    magic: [{ ascii: '%PDF-' }],
  },
  {
    id: 'png', name: 'PNG image', kind: 'image', extensions: ['png'],
    mime: 'image/png', priority: 80,
    magic: [{ hex: '89504e470d0a1a0a' }],
  },
  {
    id: 'jpeg', name: 'JPEG image', kind: 'image', extensions: ['jpg', 'jpeg', 'jpe', 'jfif'],
    mime: 'image/jpeg', priority: 80,
    magic: [{ hex: 'ffd8ff' }],
  },
  {
    id: 'gif', name: 'GIF image', kind: 'image', extensions: ['gif'],
    mime: 'image/gif', priority: 80,
    magic: [{ ascii: 'GIF87a' }, { ascii: 'GIF89a' }],
  },
  {
    id: 'webp', name: 'WebP image', kind: 'image', extensions: ['webp'],
    mime: 'image/webp', priority: 82,
    magic: [{ ascii: 'RIFF', validate: (data) => hasAscii(data, 'WEBP', 8) }],
  },
  {
    id: 'bmp', name: 'Bitmap image', kind: 'image', extensions: ['bmp', 'dib'],
    mime: 'image/bmp', priority: 60,
    magic: [{ ascii: 'BM' }],
  },
  {
    id: 'tiff', name: 'TIFF image', kind: 'image', extensions: ['tif', 'tiff'],
    mime: 'image/tiff', priority: 80,
    magic: [{ hex: '49492a00' }, { hex: '4d4d002a' }],
  },
  {
    id: 'ico', name: 'Icon image', kind: 'image', extensions: ['ico', 'cur'],
    mime: 'image/x-icon', priority: 70,
    magic: [{ hex: '00000100' }, { hex: '00000200' }],
  },
  {
    id: 'svg', name: 'SVG image', kind: 'image', extensions: ['svg', 'svgz'],
    mime: 'image/svg+xml', priority: 20,
    magic: [{ ascii: '<svg' }],
  },
  {
    id: 'gzip', name: 'gzip compressed data', kind: 'archive', extensions: ['gz', 'gzip'],
    mime: 'application/gzip', priority: 80,
    magic: [{ hex: '1f8b08' }],
  },
  {
    id: 'zip', name: 'ZIP archive', kind: 'archive',
    extensions: ['zip', 'jar', 'war', 'apk', 'aar', 'epub', 'docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp'],
    mime: 'application/zip', priority: 75,
    magic: [{ hex: '504b0304' }, { hex: '504b0506' }, { hex: '504b0708' }],
  },
  {
    id: 'bzip2', name: 'bzip2 compressed data', kind: 'archive', extensions: ['bz2', 'bz'],
    mime: 'application/x-bzip2', priority: 80,
    magic: [{ ascii: 'BZh' }],
  },
  {
    id: 'xz', name: 'XZ compressed data', kind: 'archive', extensions: ['xz'],
    mime: 'application/x-xz', priority: 80,
    magic: [{ hex: 'fd377a585a00' }],
  },
  {
    id: 'zstd', name: 'Zstandard compressed data', kind: 'archive', extensions: ['zst', 'zstd'],
    mime: 'application/zstd', priority: 80,
    magic: [{ hex: '28b52ffd' }],
  },
  {
    id: 'lz4', name: 'LZ4 frame', kind: 'archive', extensions: ['lz4'],
    mime: 'application/x-lz4', priority: 70,
    magic: [{ hex: '04224d18' }],
  },
  {
    id: '7z', name: '7-Zip archive', kind: 'archive', extensions: ['7z'],
    mime: 'application/x-7z-compressed', priority: 80,
    magic: [{ hex: '377abcaf271c' }],
  },
  {
    id: 'rar', name: 'RAR archive', kind: 'archive', extensions: ['rar'],
    mime: 'application/vnd.rar', priority: 80,
    magic: [{ ascii: 'Rar!\x1a\x07' }],
  },
  {
    id: 'tar', name: 'tar archive', kind: 'archive', extensions: ['tar'],
    mime: 'application/x-tar', priority: 70,
    magic: [{ ascii: 'ustar', offset: 257 }],
  },
  {
    id: 'cpio', name: 'cpio archive', kind: 'archive', extensions: ['cpio'],
    mime: 'application/x-cpio', priority: 60,
    magic: [{ ascii: '070701' }, { ascii: '070702' }, { ascii: '070707' }],
  },
  {
    id: 'elf', name: 'ELF object', kind: 'executable', extensions: ['elf', 'o', 'so', 'ko'],
    mime: 'application/x-elf', priority: 85,
    magic: [{ hex: '7f454c46' }],
  },
  {
    id: 'pe', name: 'PE/COFF executable', kind: 'executable',
    extensions: ['exe', 'dll', 'sys', 'efi', 'scr', 'cpl', 'ocx'],
    mime: 'application/vnd.microsoft.portable-executable', priority: 85,
    magic: [{ hex: '4d5a', validate: isPe }],
  },
  {
    id: 'macho', name: 'Mach-O object', kind: 'executable',
    extensions: ['macho', 'dylib', 'bundle'],
    mime: 'application/x-mach-binary', priority: 80,
    magic: [
      { hex: 'feedface' }, { hex: 'feedfacf' }, { hex: 'cefaedfe' },
      { hex: 'cffaedfe' }, { hex: 'cafebabe', validate: isFatMachO },
      { hex: 'bebafeca', validate: isFatMachO },
    ],
  },
  {
    id: 'java-class', name: 'Java class file', kind: 'executable', extensions: ['class'],
    mime: 'application/java-vm', priority: 84,
    magic: [{ hex: 'cafebabe', validate: isJavaClass }],
  },
  {
    id: 'dex', name: 'Dalvik executable', kind: 'executable', extensions: ['dex'],
    mime: 'application/x-dex', priority: 80,
    magic: [{ ascii: 'dex\n' }],
  },
  {
    id: 'wasm', name: 'WebAssembly module', kind: 'executable', extensions: ['wasm'],
    mime: 'application/wasm', priority: 90,
    magic: [{ hex: '0061736d' }],
  },
  {
    id: 'woff', name: 'WOFF font', kind: 'font', extensions: ['woff'],
    mime: 'font/woff', priority: 80,
    magic: [{ ascii: 'wOFF' }],
  },
  {
    id: 'woff2', name: 'WOFF2 font', kind: 'font', extensions: ['woff2'],
    mime: 'font/woff2', priority: 80,
    magic: [{ ascii: 'wOF2' }],
  },
  {
    id: 'ttf', name: 'TrueType font', kind: 'font', extensions: ['ttf', 'ttc'],
    mime: 'font/ttf', priority: 75,
    magic: [{ hex: '00010000' }, { ascii: 'true' }, { ascii: 'ttcf' }],
  },
  {
    id: 'otf', name: 'OpenType font', kind: 'font', extensions: ['otf'],
    mime: 'font/otf', priority: 75,
    magic: [{ ascii: 'OTTO' }],
  },
  {
    id: 'pcap', name: 'pcap capture', kind: 'capture', extensions: ['pcap'],
    mime: 'application/vnd.tcpdump.pcap', priority: 70,
    magic: [{ hex: 'd4c3b2a1' }, { hex: 'a1b2c3d4' }, { hex: '4d3cb2a1' }, { hex: 'a1b23c4d' }],
  },
  {
    id: 'pcapng', name: 'pcapng capture', kind: 'capture', extensions: ['pcapng'],
    mime: 'application/x-pcapng', priority: 72,
    magic: [{ hex: '0a0d0d0a' }],
  },
  {
    id: 'wav', name: 'WAV audio', kind: 'audio', extensions: ['wav', 'wave'],
    mime: 'audio/wav', priority: 82,
    magic: [{ ascii: 'RIFF', validate: (data) => hasAscii(data, 'WAVE', 8) }],
  },
  {
    id: 'avi', name: 'AVI video', kind: 'video', extensions: ['avi'],
    mime: 'video/x-msvideo', priority: 82,
    magic: [{ ascii: 'RIFF', validate: (data) => hasAscii(data, 'AVI ', 8) }],
  },
  {
    id: 'flac', name: 'FLAC audio', kind: 'audio', extensions: ['flac'],
    mime: 'audio/flac', priority: 80,
    magic: [{ ascii: 'fLaC' }],
  },
  {
    id: 'ogg', name: 'Ogg container', kind: 'audio', extensions: ['ogg', 'oga', 'ogv', 'opus'],
    mime: 'application/ogg', priority: 80,
    magic: [{ ascii: 'OggS' }],
  },
  {
    id: 'mp3', name: 'MPEG audio', kind: 'audio', extensions: ['mp3'],
    mime: 'audio/mpeg', priority: 55,
    magic: [{ ascii: 'ID3' }, { hex: 'fffb' }, { hex: 'fff3' }, { hex: 'fff2' }],
  },
  {
    id: 'mp4', name: 'MP4 media', kind: 'video', extensions: ['mp4', 'm4a', 'm4v', 'mov'],
    mime: 'video/mp4', priority: 72,
    magic: [{ ascii: 'ftyp', offset: 4 }],
  },
  {
    id: 'matroska', name: 'Matroska media', kind: 'video', extensions: ['mkv', 'webm', 'mka'],
    mime: 'video/x-matroska', priority: 78,
    magic: [{ hex: '1a45dfa3' }],
  },
  {
    id: 'iso9660', name: 'ISO 9660 image', kind: 'image', extensions: ['iso'],
    mime: 'application/x-iso9660-image', priority: 80,
    magic: [{ ascii: 'CD001', offset: 0x8001 }],
  },
  {
    id: 'squashfs', name: 'SquashFS image', kind: 'image', extensions: ['squashfs', 'sqfs'],
    mime: 'application/vnd.squashfs', priority: 80,
    magic: [{ ascii: 'hsqs' }, { ascii: 'sqsh' }],
  },
  {
    id: 'sqlite', name: 'SQLite database', kind: 'database', extensions: ['sqlite', 'sqlite3', 'db'],
    mime: 'application/vnd.sqlite3', priority: 80,
    magic: [{ ascii: 'SQLite format 3\0' }],
  },
  {
    id: 'pem', name: 'PEM text', kind: 'text', extensions: ['pem', 'crt', 'cer', 'key'],
    mime: 'application/x-pem-file', priority: 40,
    magic: [{ ascii: '-----BEGIN ' }],
  },
  {
    id: 'utf8-bom', name: 'UTF-8 text with BOM', kind: 'text',
    mime: 'text/plain; charset=utf-8', priority: 45,
    magic: [{ hex: 'efbbbf' }],
  },
  {
    id: 'utf16le-bom', name: 'UTF-16LE text with BOM', kind: 'text',
    mime: 'text/plain; charset=utf-16le', priority: 45,
    magic: [{ hex: 'fffe' }],
  },
  {
    id: 'utf16be-bom', name: 'UTF-16BE text with BOM', kind: 'text',
    mime: 'text/plain; charset=utf-16be', priority: 45,
    magic: [{ hex: 'feff' }],
  },
  {
    id: 'xml', name: 'XML document', kind: 'document', extensions: ['xml', 'xsd', 'xsl', 'xslt'],
    mime: 'application/xml', priority: 15,
    magic: [{ ascii: '<?xml' }],
  },
  {
    id: 'html', name: 'HTML document', kind: 'document', extensions: ['html', 'htm'],
    mime: 'text/html', priority: 15,
    magic: [{ ascii: '<!doctype html' }, { ascii: '<html' }],
  },
  {
    id: 'json', name: 'JSON document', kind: 'document', extensions: ['json'],
    mime: 'application/json', priority: 10,
    magic: [{ ascii: '{' }, { ascii: '[' }],
  },
  {
    id: 'aml', name: 'ACPI machine language', kind: 'firmware', extensions: ['aml'],
    mime: 'application/x-acpi-aml', priority: 5,
  },
  {
    id: 'bin', name: 'Binary data', kind: 'data', extensions: ['bin', 'dat', 'fw', 'rom'],
    mime: 'application/octet-stream', priority: -100,
  },
  {
    id: 'text', name: 'Plain text', kind: 'text',
    extensions: ['txt', 'text', 'md', 'markdown', 'csv', 'tsv', 'log', 'ini', 'cfg', 'conf', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'js', 'mjs', 'ts', 'rs', 'java', 'kt', 'py', 'sh'],
    mime: 'text/plain', priority: -90,
  },
]);

/**
 * A registry instance. The built-in table is frozen, but a registry can add
 * private entries at runtime.
 */
export class FileTypeRegistry {
  /** @param {FileType[]} [types] */
  constructor(types = FILE_TYPES) {
    /** @type {Map<string, any>} */
    this.byId = new Map();
    /** @type {Map<string, any>} */
    this.byExtension = new Map();
    for (const type of types) this.register(type);
  }

  /** @param {FileType} definition */
  register(definition) {
    const type = freezeType(definition);
    if (this.byId.has(type.id)) throw new Error(`filetypes: duplicate id ${type.id}`);
    for (const extension of type.extensions) {
      const previous = this.byExtension.get(extension);
      if (previous) {
        throw new Error(`filetypes: extension .${extension} already belongs to ${previous.id}`);
      }
    }
    this.byId.set(type.id, type);
    for (const extension of type.extensions) this.byExtension.set(extension, type);
    return type;
  }

  /** @param {string} id */
  get(id) {
    return this.byId.get(String(id).toLowerCase()) || null;
  }

  /** @param {string} extension */
  fromExtension(extension) {
    return this.byExtension.get(String(extension).toLowerCase().replace(/^\./, '')) || null;
  }

  list() {
    return Array.from(this.byId.values());
  }

  /**
   * @param {string} name
   * @returns {{type: any, extension: string}|null}
   */
  classifyExtension(name) {
    const extension = extensionOf(name);
    if (!extension) return null;
    const type = this.byExtension.get(extension);
    return type ? { type, extension } : null;
  }

  /**
   * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
   * @returns {{type: any, magic: Magic, score: number}|null}
   */
  classifyMagic(input) {
    const data = toBytes(input);
    let best = null;
    for (const type of this.byId.values()) {
      for (const magic of type.magic) {
        if (!matchesMagic(data, magic)) continue;
        const score = (magic.bytes.length * 8) + (magic.offset === 0 ? 16 : 0) +
          type.priority;
        if (!best || score > best.score) best = { type, magic, score };
      }
    }
    if (best) return best;

    // Text is a fallback, not a signature: do not let it beat a real header.
    if (startsWithText(data, '\xef\xbb\xbf')) {
      return { type: this.get('utf8-bom'), magic: null, score: -50 };
    }
    if (isText(data)) {
      let start = 0;
      while (start < data.length && (data[start] === 32 || data[start] === 9 ||
        data[start] === 10 || data[start] === 13 || data[start] === 12)) start++;
      let type = this.get('text');
      if (startsWithText(data, '<?xml', start)) type = this.get('xml');
      else if (startsWithText(data, '<!doctype html', start) ||
        startsWithText(data, '<html', start)) {
        type = this.get('html');
      } else if (startsWithText(data, '{', start) || startsWithText(data, '[', start)) {
        type = this.get('json');
      }
      if (type) return { type, magic: null, score: -50 };
    }
    return null;
  }

  /**
   * Classify a file by name and/or bytes.
   *
   * @param {{name?: string, data?: Uint8Array|ArrayBuffer|ArrayBufferView|number[]}} file
   * @returns {null|{type: any, id: string, name: string, kind: string, mime: string,
   *   extensions: string[], extension: string|null, extensionMatch: boolean,
   *   magicMatch: boolean, source: 'magic'|'extension'|'text'|'fallback',
   *   confidence: number, mismatch: boolean}}
   */
  classify(file = {}) {
    const extensionResult = file.name ? this.classifyExtension(file.name) : null;
    const data = file.data == null ? null : toBytes(file.data);
    const magicResult = data && data.length > 0 ? this.classifyMagic(data) : null;

    let type = null;
    let source = 'fallback';
    let confidence = 0;
    if (magicResult && magicResult.type) {
      type = magicResult.type;
      source = magicResult.magic ? 'magic' : 'text';
      confidence = magicResult.magic ? 1 : 0.6;
    } else if (extensionResult) {
      type = extensionResult.type;
      source = 'extension';
      confidence = 0.45;
    } else if (data && data.length === 0) {
      type = this.get('bin');
      source = 'fallback';
      confidence = 0;
    } else {
      return null;
    }

    const extension = extensionResult ? extensionResult.extension : extensionOf(file.name);
    const extensionMatch = !!extensionResult && extensionResult.type === type;
    const magicMatch = !!magicResult && magicResult.type === type;
    return {
      type,
      id: type.id,
      name: type.name,
      kind: type.kind,
      mime: type.mime,
      extensions: type.extensions,
      extension,
      extensionMatch,
      magicMatch,
      source,
      confidence: extensionMatch && magicMatch ? 1 : confidence,
      mismatch: !!extensionResult && !!magicResult && extensionResult.type !== magicResult.type,
    };
  }
}

/** Extract the lowercase extension from a path or URL without touching a filesystem. */
export function extensionOf(name) {
  let source = String(name || '');
  const query = source.search(/[?#]/);
  if (query >= 0) source = source.slice(0, query);
  let slash = -1;
  for (let i = source.length - 1; i >= 0; i--) {
    const char = source.charCodeAt(i);
    if (char === 47 || char === 92) { slash = i; break; }
  }
  const base = source.slice(slash + 1);
  let dot = -1;
  for (let i = base.length - 1; i >= 0; i--) {
    if (base.charCodeAt(i) === 46) { dot = i; break; }
  }
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

function matchesMagic(data, magic) {
  const offset = magic.offset | 0;
  if (offset < 0 || data.length < offset + magic.bytes.length) return false;
  for (let i = 0; i < magic.bytes.length; i++) {
    const mask = magic.mask ? magic.mask[i] : 0xff;
    if ((data[offset + i] & mask) !== (magic.bytes[i] & mask)) return false;
  }
  return magic.validate ? magic.validate(data) === true : true;
}

/** Built-in registry. */
export const fileTypes = new FileTypeRegistry();

/** @param {FileType} definition */
export function registerFileType(definition) {
  return fileTypes.register(definition);
}

/** @param {string} id */
export function getFileType(id) {
  return fileTypes.get(id);
}

/** @param {string} name */
export function classifyExtension(name) {
  return fileTypes.classifyExtension(name);
}

/** @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} data */
export function classifyMagic(data) {
  return fileTypes.classifyMagic(data);
}

/** @param {{name?: string, data?: Uint8Array|ArrayBuffer|ArrayBufferView|number[]}} file */
export function classify(file) {
  return fileTypes.classify(file);
}
