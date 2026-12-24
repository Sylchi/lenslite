/**
 * Portable stage-2 image layout and in-memory encoder.
 *
 * `layoutImage()` computes every section, record and blob offset once.
 * `encodeImage()` materialises the whole image in memory and seals it with a
 * pure-JS SHA-1; it is the browser path. The disk `writeImage()` reuses the same
 * layout but streams chunks through the machine filesystem adapter.
 */

import {
  MAGIC, FOOTER_MAGIC, VERSION, HEADER_SIZE, SECTION_ENTRY_SIZE, FOOTER_SIZE,
  FOOTER_DIGEST_OFF, SEC, FILE_RECORD_SIZE, MODULE_RECORD_SIZE, EDGE_RECORD_SIZE,
  DOMAIN, FF, strAt,
} from './format.js';
import { sha1, sha1Hex } from './stdlib/hash.js';

/** @param {number} n @returns {number} */
const align64 = (n) => (n + 63) & ~63;

/**
 * @typedef {Object} SectionDesc
 * @property {number} id
 * @property {number} flags
 * @property {number} off
 * @property {number} len
 * @property {number} count
 */

/**
 * Compute the complete image layout without writing anything.
 *
 * @param {{
 *   scan: import('./scan.ms').RepoScan,
 *   graph: any,
 *   strtab: import('./format.js').StrTab,
 *   meta: Record<string, any>,
 *   srcInfo?: Map<number, any>,
 * }} input
 */
export function layoutImage(input) {
  const { scan, graph, strtab, meta, srcInfo } = input;
  const files = scan.files;
  const modules = graph.modules;

  // ---------------------------------------------------------- file records
  const fileBuf = Buffer.allocUnsafe(files.length * FILE_RECORD_SIZE);
  /** @type {bigint[]} */
  const blobOffsets = new Array(files.length);
  let deduped = 0;

  // Blob offsets are computed first so the records can point at them; padding
  // keeps every file start 8-byte aligned for cheap mmap reads.
  let blobCursor = 0;
  /** @type {Map<string, number>} */
  const hashToOffset = new Map();
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (!f.data || f.data.length === 0) {
      blobOffsets[i] = 0n;
      continue;
    }
    const key = f.hash;
    const prev = hashToOffset.get(key);
    if (prev !== undefined) {
      blobOffsets[i] = BigInt(prev);
      deduped++;
      continue;
    }
    blobCursor = (blobCursor + 7) & ~7;
    hashToOffset.set(key, blobCursor);
    blobOffsets[i] = BigInt(blobCursor);
    blobCursor += f.data.length;
  }

  const emptyOff = strtab.add('');
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const o = i * FILE_RECORD_SIZE;
    const info = f.source && srcInfo ? srcInfo.get(i) : null;
    fileBuf.writeUInt32LE(strtab.add(f.rel), o);
    fileBuf.writeUInt32LE(info?.pkg ? strtab.add(info.pkg) : emptyOff, o + 4);
    fileBuf.writeUInt32LE(f.size, o + 8);
    fileBuf.writeBigUInt64LE(blobOffsets[i], o + 12);
    fileBuf.writeBigUInt64LE(f.hash64, o + 20);
    fileBuf.writeUInt32LE(Math.floor(f.mtimeMs / 1000), o + 28);
    let flags = 0;
    if (f.text) flags |= FF.TEXT;
    if (f.symlink) flags |= FF.SYMLINK;
    if (f.broken) flags |= FF.BROKEN;
    if (f.source) flags |= FF.SOURCE;
    if (f.data && blobOffsets[i] >= 0n && f.data.length) {
      const first = hashToOffset.get(f.hash);
      if (first !== undefined && BigInt(first) !== blobOffsets[i]) flags |= FF.DEDUPED;
    }
    fileBuf.writeUInt32LE(flags, o + 32);
    fileBuf.writeUInt32LE(strtab.add(f.ext), o + 36);
  }

  // -------------------------------------------------------- module records
  const srcCount = new Map();
  for (const e of graph.moduleFileEdges) srcCount.set(e.from, (srcCount.get(e.from) || 0) + 1);
  const depCount = new Map();
  for (const e of graph.moduleEdges) depCount.set(e.from, (depCount.get(e.from) || 0) + 1);

  const moduleBuf = Buffer.allocUnsafe(modules.length * MODULE_RECORD_SIZE);
  for (let i = 0; i < modules.length; i++) {
    const m = modules[i];
    const o = i * MODULE_RECORD_SIZE;
    moduleBuf.writeUInt32LE(strtab.add(m.name), o);
    moduleBuf.writeUInt32LE(strtab.add(m.type), o + 4);
    moduleBuf.writeUInt32LE(strtab.add(m.dir), o + 8);
    moduleBuf.writeUInt32LE(m.fileId >= 0 ? m.fileId : 0xffffffff, o + 12);
    moduleBuf.writeUInt32LE(m.line, o + 16);
    moduleBuf.writeUInt16LE(m.flags & 0xffff, o + 20);
    moduleBuf.writeUInt16LE(Math.min(m.propCount, 0xffff), o + 22);
    moduleBuf.writeUInt32LE(Math.min(srcCount.get(i) || 0, 0xffffffff), o + 24);
    moduleBuf.writeUInt32LE(Math.min(depCount.get(i) || 0, 0xffffffff), o + 28);
  }

  // ----------------------------------------------------------- edge records
  const mm = graph.moduleEdges.length;
  const mf = graph.moduleFileEdges.length;
  const ff = graph.fileEdges.length;
  const fp = graph.pkgEdges.length;
  const edgeCount = mm + mf + ff + fp;
  const edgeBuf = Buffer.allocUnsafe(edgeCount * EDGE_RECORD_SIZE);

  let e = 0;
  const putEdge = (from, to, kind, fromDomain, toDomain) => {
    const o = e * EDGE_RECORD_SIZE;
    edgeBuf.writeUInt32LE(from, o);
    edgeBuf.writeUInt32LE(to, o + 4);
    edgeBuf.writeUInt8(kind, o + 8);
    edgeBuf.writeUInt8(fromDomain, o + 9);
    edgeBuf.writeUInt8(toDomain, o + 10);
    edgeBuf.writeUInt8(0, o + 11);
    edgeBuf.writeUInt32LE(0, o + 12);
    e++;
  };
  for (const x of graph.moduleEdges) putEdge(x.from, x.to, x.kind, DOMAIN.MODULE, DOMAIN.MODULE);
  for (const x of graph.moduleFileEdges) putEdge(x.from, x.to, x.kind, DOMAIN.MODULE, DOMAIN.FILE);
  for (const x of graph.fileEdges) putEdge(x.from, x.to, x.kind, DOMAIN.FILE, DOMAIN.FILE);
  for (const x of graph.pkgEdges) putEdge(x.from, x.to, x.kind, DOMAIN.FILE, DOMAIN.PACKAGE);

  // ---------------------------------------------------------- package table
  const pkgBuf = Buffer.allocUnsafe(graph.packages.length * 4);
  for (let i = 0; i < graph.packages.length; i++) {
    pkgBuf.writeUInt32LE(strtab.add(graph.packages[i]), i * 4);
  }

  const strBuf = strtab.seal();
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');

  // -------------------------------------------------------------- layout
  const sectionCount = 7;
  /** @type {SectionDesc[]} */
  const sections = [
    { id: SEC.STR, flags: 0, off: 0, len: strBuf.length, count: strtab.index.size },
    { id: SEC.FILES, flags: 0, off: 0, len: fileBuf.length, count: files.length },
    { id: SEC.MODULES, flags: 0, off: 0, len: moduleBuf.length, count: modules.length },
    { id: SEC.EDGES, flags: 0, off: 0, len: edgeBuf.length, count: edgeCount },
    { id: SEC.PKGS, flags: 0, off: 0, len: pkgBuf.length, count: graph.packages.length },
    { id: SEC.BLOB, flags: 0, off: 0, len: blobCursor, count: files.length },
    { id: SEC.META, flags: 0, off: 0, len: metaBuf.length, count: 1 },
  ];

  let cursor = align64(HEADER_SIZE + sectionCount * SECTION_ENTRY_SIZE);
  for (const s of sections) {
    cursor = align64(cursor);
    s.off = cursor;
    cursor += s.len;
  }
  cursor = align64(cursor);
  const footerOff = cursor;
  const total = footerOff + FOOTER_SIZE;

  // --------------------------------------------------------------- header
  const header = Buffer.alloc(HEADER_SIZE);
  header.set(MAGIC, 0);
  header.writeUInt32LE(VERSION, 8);
  header.writeUInt32LE(0, 12);
  header.writeUInt32LE(sectionCount, 16);
  header.writeUInt32LE(0, 20);
  header.writeBigUInt64LE(BigInt(total), 24);
  header.writeUInt32LE(files.length, 32);
  header.writeUInt32LE(modules.length, 36);
  header.writeUInt32LE(edgeCount, 40);
  header.writeUInt32LE(graph.packages.length, 44);
  header.writeBigUInt64LE(BigInt(blobCursor), 48);

  const table = Buffer.alloc(sectionCount * SECTION_ENTRY_SIZE);
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i];
    const o = i * SECTION_ENTRY_SIZE;
    table.writeUInt32LE(s.id, o);
    table.writeUInt32LE(s.flags, o + 4);
    table.writeBigUInt64LE(BigInt(s.off), o + 8);
    table.writeBigUInt64LE(BigInt(s.len), o + 16);
    table.writeBigUInt64LE(BigInt(s.count), o + 24);
    table.writeBigUInt64LE(0n, o + 32);
  }

  /** @type {{off: number, bytes: Uint8Array}[]} */
  const segments = [
    { off: 0, bytes: header },
    { off: HEADER_SIZE, bytes: table },
    { off: sections[0].off, bytes: strBuf },
    { off: sections[1].off, bytes: fileBuf },
    { off: sections[2].off, bytes: moduleBuf },
    { off: sections[3].off, bytes: edgeBuf },
    { off: sections[4].off, bytes: pkgBuf },
    { off: sections[6].off, bytes: metaBuf },
  ];

  // Blob: each unique file once, in file order.
  const blobStart = sections[5].off;
  const writtenHash = new Set();
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (!f.data || f.data.length === 0) continue;
    if (writtenHash.has(f.hash)) continue;
    writtenHash.add(f.hash);
    segments.push({ off: blobStart + Number(blobOffsets[i]), bytes: f.data });
  }
  segments.sort((a, b) => a.off - b.off);

  /** @type {Record<string, SectionDesc>} */
  const byId = {};
  for (const s of sections) byId[s.id] = s;

  return {
    files,
    modules,
    sections,
    byId,
    sectionCount,
    total,
    footerOff,
    blobCursor,
    deduped,
    segments,
  };
}

/**
 * Encode a complete image in memory.
 *
 * @param {Parameters<typeof layoutImage>[0]} input
 * @returns {{ image: Uint8Array, bytes: number, blobBytes: number,
 *            deduped: number, sections: Record<string, SectionDesc>, sha1: string }}
 */
export function encodeImage(input) {
  const layout = layoutImage(input);
  const image = Buffer.alloc(layout.total);
  for (const seg of layout.segments) image.set(seg.bytes, seg.off);

  const digest = sha1(image.subarray(0, layout.footerOff));
  image.set(FOOTER_MAGIC, layout.footerOff);
  image.set(digest, layout.footerOff + FOOTER_DIGEST_OFF);

  return {
    image,
    bytes: layout.total,
    blobBytes: layout.blobCursor,
    deduped: layout.deduped,
    sections: layout.byId,
    sha1: sha1Hex(digest),
  };
}

/**
 * Decode one FILE record.
 * @param {Uint8Array} rec
 * @param {Uint8Array} str
 * @param {number} idx
 */
export function decodeFileRecord(rec, str, idx) {
  const o = idx * FILE_RECORD_SIZE;
  return {
    id: idx,
    path: strAt(str, rec.readUInt32LE(o)),
    pkg: strAt(str, rec.readUInt32LE(o + 4)),
    size: rec.readUInt32LE(o + 8),
    blobOff: Number(rec.readBigUInt64LE(o + 12)),
    hash64: rec.readBigUInt64LE(o + 20),
    mtime: rec.readUInt32LE(o + 28),
    flags: rec.readUInt32LE(o + 32),
    ext: strAt(str, rec.readUInt32LE(o + 36)),
  };
}

/**
 * Decode one MODULE record.
 * @param {Uint8Array} rec
 * @param {Uint8Array} str
 * @param {number} idx
 */
export function decodeModuleRecord(rec, str, idx) {
  const o = idx * MODULE_RECORD_SIZE;
  return {
    id: idx,
    name: strAt(str, rec.readUInt32LE(o)),
    type: strAt(str, rec.readUInt32LE(o + 4)),
    dir: strAt(str, rec.readUInt32LE(o + 8)),
    fileId: rec.readUInt32LE(o + 12),
    line: rec.readUInt32LE(o + 16),
    flags: rec.readUInt16LE(o + 20),
    propCount: rec.readUInt16LE(o + 22),
    srcCount: rec.readUInt32LE(o + 24),
    depCount: rec.readUInt32LE(o + 28),
  };
}

/**
 * Decode all edges.
 * @param {Uint8Array} buf
 * @param {number} count
 */
export function decodeEdges(buf, count) {
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    const o = i * EDGE_RECORD_SIZE;
    out[i] = {
      from: buf.readUInt32LE(o),
      to: buf.readUInt32LE(o + 4),
      kind: buf.readUInt8(o + 8),
      fromDomain: buf.readUInt8(o + 9),
      toDomain: buf.readUInt8(o + 10),
    };
  }
  return out;
}
