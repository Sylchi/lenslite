/**
 * DTS emitter and JSON view for a device tree.
 *
 * The emitter is intentionally conservative: flattened properties have no type
 * information, so it uses dtc's own rule of thumb. NUL-terminated printable
 * data becomes one or more strings, data whose length is a multiple of four
 * becomes a cell array, and everything else becomes a byte string. All three
 * renderings preserve the exact bytes.
 */

import { bytesToHex } from '../stdlib/bytes.js';

/** @param {number} byte */
function isPrintableStringByte(byte) {
  return (byte >= 0x20 && byte <= 0x7e) || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

/**
 * Split a NUL-terminated printable byte string into its components, or return
 * null when the bytes are not a sequence of printable strings.
 *
 * @param {Uint8Array} bytes
 * @returns {Uint8Array[]|null}
 */
export function splitStringValue(bytes) {
  if (bytes.length === 0 || bytes[bytes.length - 1] !== 0) return null;
  const parts = [];
  let start = 0;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte === 0) {
      parts.push(bytes.subarray(start, i));
      start = i + 1;
      continue;
    }
    if (!isPrintableStringByte(byte)) return null;
  }
  return start === bytes.length ? parts : null;
}

/** @param {Uint8Array} bytes @returns {string} */
function escapeString(bytes) {
  let out = '"';
  for (const byte of bytes) {
    if (byte === 0x22) out += '\\"';
    else if (byte === 0x5c) out += '\\\\';
    else if (byte === 0x0a) out += '\\n';
    else if (byte === 0x09) out += '\\t';
    else if (byte === 0x0d) out += '\\r';
    else if (byte >= 0x20 && byte <= 0x7e) out += String.fromCharCode(byte);
    else out += `\\x${byte.toString(16).padStart(2, '0')}`;
  }
  return `${out}"`;
}

/** @param {Uint8Array} bytes @returns {string} */
function formatByteString(bytes) {
  const parts = [];
  for (const byte of bytes) parts.push(byte.toString(16).padStart(2, '0'));
  return parts.join(' ');
}

/**
 * Render a property value.
 *
 * @param {Uint8Array} bytes
 * @param {string} continuationIndent
 * @returns {string|null} null means the property has no value (`prop;`)
 */
export function formatPropertyValue(bytes, continuationIndent = '\t') {
  if (bytes.length === 0) return null;

  const strings = splitStringValue(bytes);
  if (strings) return strings.map(escapeString).join(', ');

  if (bytes.length % 4 === 0) {
    const words = [];
    for (let i = 0; i < bytes.length; i += 4) {
      const word = ((bytes[i] << 24) | (bytes[i + 1] << 16) |
        (bytes[i + 2] << 8) | bytes[i + 3]) >>> 0;
      words.push(`0x${word.toString(16)}`);
    }
    return `<${words.join(' ')}>`;
  }

  if (bytes.length <= 16) return `[${formatByteString(bytes)}]`;
  const chunks = [];
  for (let i = 0; i < bytes.length; i += 16) {
    chunks.push(formatByteString(bytes.subarray(i, i + 16)));
  }
  return `[${chunks.join(`\n${continuationIndent}`)}]`;
}

/**
 * Emit a device tree as DTS source.
 *
 * @param {import('./tree.js').DeviceTree} tree
 * @param {{indent?: string, keepSymbols?: boolean}} [opts]
 * @returns {string}
 */
export function emitDts(tree, opts = {}) {
  const indent = opts.indent ?? '\t';
  const keepSymbols = opts.keepSymbols ?? false;
  /** @type {string[]} */
  const lines = [];

  lines.push('/dts-v1/;');
  if (tree.plugin) lines.push('/plugin/;');
  lines.push('');

  for (const [address, size] of tree.memReserves) {
    lines.push(
      `/memreserve/ 0x${BigInt(address).toString(16).padStart(16, '0')} ` +
      `0x${BigInt(size).toString(16).padStart(16, '0')};`,
    );
  }
  if (tree.memReserves.length) lines.push('');

  /**
   * @param {import('./tree.js').DeviceTreeNode} node
   * @param {number} depth
   */
  const renderNode = (node, depth) => {
    const prefix = indent.repeat(depth);
    const labels = node.labels.length ? `${node.labels.join(': ')}: ` : '';
    const omit = node.omitIfNoRef ? '/omit-if-no-ref/ ' : '';
    const name = node.parent === null && node.name === '' ? '/' : node.name;
    lines.push(`${prefix}${omit}${labels}${name} {`);

    for (const property of node.propertyList) {
      const propertyPrefix = indent.repeat(depth + 1);
      const propertyLabels = property.labels.length
        ? `${property.labels.join(': ')}: `
        : '';
      const value = formatPropertyValue(
        property.value,
        propertyPrefix + indent,
      );
      if (value === null) {
        lines.push(`${propertyPrefix}${propertyLabels}${property.name};`);
      } else {
        lines.push(`${propertyPrefix}${propertyLabels}${property.name} = ${value};`);
      }
    }

    for (const child of node.childList) {
      if (!keepSymbols && child.name === '__symbols__') continue;
      renderNode(child, depth + 1);
    }
    lines.push(`${prefix}};`);
  };

  renderNode(tree.root, 0);
  return `${lines.join('\n')}\n`;
}

/**
 * Convert a device tree into a JSON-friendly structure. BigInts become
 * hexadecimal strings so the result is safe for `JSON.stringify`.
 *
 * @param {import('./tree.js').DeviceTree} tree
 * @returns {Record<string, any>}
 */
export function treeToJson(tree) {
  /**
   * @param {import('./tree.js').DeviceTreeNode} node
   * @returns {Record<string, any>}
   */
  const nodeToJson = (node) => {
    const properties = node.propertyList.map((property) => {
      const strings = splitStringValue(property.value);
      return {
        name: property.name,
        labels: [...property.labels],
        length: property.value.length,
        hex: bytesToHex(property.value),
        strings: strings ? strings.map((part) => new TextDecoder().decode(part)) : null,
      };
    });
    return {
      name: node.name,
      path: node.path,
      labels: [...node.labels],
      omitIfNoRef: node.omitIfNoRef,
      properties,
      children: node.childList.map(nodeToJson),
    };
  };

  return {
    version: tree.version,
    lastCompVersion: tree.lastCompVersion,
    bootCpuidPhys: tree.bootCpuidPhys,
    memReserves: tree.memReserves.map(([address, size]) => [
      `0x${BigInt(address).toString(16)}`,
      `0x${BigInt(size).toString(16)}`,
    ]),
    labels: [...tree.labels]
      .map(([label, node]) => ({ label, path: node.path }))
      .sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0)),
    root: nodeToJson(tree.root),
  };
}
