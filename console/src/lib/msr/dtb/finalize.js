/**
 * Finalization for a parsed device tree.
 *
 * Parsing deliberately leaves three things unresolved:
 *
 *   - node references (`&label { ... }`) and `/delete-node/ &label`, because a
 *     label may be defined later in the file or in a later include;
 *   - `&label` / `&{/path}` property references, which become phandles;
 *   - `/omit-if-no-ref/`, which depends on the complete reference graph.
 *
 * This module applies those operations, assigns phandles (respecting explicit
 * `phandle` and `linux,phandle` properties), and turns every property's chunk
 * list into its final bytes.
 */

import { DtbError, DtbUnsupportedError, DtsSyntaxError } from '../errors.js';
import { concatBytes } from '../stdlib/bytes.js';
import { DeviceTreeNode } from './tree.js';

/** @param {number} value @returns {Uint8Array} */
function uint32Bytes(value) {
  return new Uint8Array([
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]);
}

/** @param {Uint8Array} bytes @returns {number} */
function readUint32(bytes) {
  return ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
}

/**
 * Concatenate only literal chunks. Returns null when the property contains an
 * unresolved reference.
 *
 * @param {import('./tree.js').DeviceTreeProperty} property
 * @returns {Uint8Array|null}
 */
function literalValue(property) {
  if (!property.parts) return property.value;
  const chunks = [];
  for (const part of property.parts) {
    if (part instanceof Uint8Array) chunks.push(part);
    else return null;
  }
  return concatBytes(...chunks);
}

/**
 * @param {import('./tree.js').DeviceTree} tree
 * @param {{kind: 'label'|'path', value: string, file?: string, line?: number, column?: number}} ref
 * @returns {DeviceTreeNode}
 */
function resolveReference(tree, ref) {
  const where = { file: ref.file, line: ref.line, column: ref.column };
  if (ref.kind === 'label') {
    const node = tree.labels.get(ref.value);
    if (!node) {
      throw new DtsSyntaxError(`reference to undefined label "&${ref.value}"`, where);
    }
    return node;
  }
  try {
    return tree.getNodeByPath(ref.value);
  } catch (error) {
    throw new DtsSyntaxError(
      `reference to undefined node "&{${ref.value}}": ${error.message}`,
      where,
    );
  }
}

/**
 * Merge an override body into an existing node. Properties replace existing
 * ones; child nodes merge recursively, which matches dtc's node-reference
 * semantics (`&uart1 { status = "okay"; };`).
 *
 * @param {DeviceTreeNode} target
 * @param {DeviceTreeNode} source
 */
function mergeNode(target, source) {
  // `/delete-property/` and `/delete-node/` in the override body may name
  // members that exist only on the target, so they were recorded rather than
  // applied while parsing.
  for (const name of source.deletedProperties) target.removeProperty(name);
  for (const name of source.deletedChildren) target.removeChild(name);
  for (const property of source.propertyList) {
    target.addProperty(property.name, property.value, {
      replace: true,
      labels: property.labels,
      parts: property.parts,
    });
  }
  for (const child of source.childList) {
    let destination = target.getChild(child.name);
    if (destination) {
      mergeNode(destination, child);
      for (const label of child.labels) {
        if (!destination.labels.includes(label)) destination.labels.push(label);
      }
    } else {
      child.parent = target;
      destination = child;
      target.children.set(child.name, destination);
    }
  }
}

/** @param {DeviceTreeNode} node @param {DeviceTreeNode} root */
function depth(node) {
  let value = 0;
  for (let current = node; current.parent; current = current.parent) value++;
  return value;
}

/**
 * Finish a parsed device tree in place.
 *
 * @param {import('./tree.js').DeviceTree} tree
 * @returns {import('./tree.js').DeviceTree}
 */
export function finalizeDeviceTree(tree) {
  if (tree.finalized) return tree;
  if (tree.plugin) {
    throw new DtbUnsupportedError(
      '/plugin/ overlay output is not implemented; compile a base tree without /plugin/',
    );
  }

  // Labels from ordinary definitions are enough to resolve the first pending
  // override/delete. New nodes introduced by an override can carry labels for
  // later operations, so rebuild after each one.
  tree.rebuildLabels();
  const pending = tree.pendingOps ?? [];
  for (const operation of pending) {
    if (operation.kind === 'delete') {
      const target = resolveReference(tree, operation.ref);
      if (target === tree.root) {
        throw new DtsSyntaxError('the root node cannot be deleted', operation.ref);
      }
      target.parent.removeChild(target.name);
      tree.rebuildLabels();
      continue;
    }
    if (operation.kind === 'override') {
      const target = resolveReference(tree, operation.ref);
      mergeNode(target, operation.node);
      tree.rebuildLabels();
      continue;
    }
    throw new DtbError(`unknown pending device-tree operation "${operation.kind}"`);
  }
  tree.pendingOps = [];
  tree.rebuildLabels();

  // Explicit phandles are visible to references regardless of where they are
  // declared, so collect them before allocating any new ones.
  /** @type {Map<number, DeviceTreeNode>} */
  const usedPhandles = new Map();
  tree.walk((node) => {
    let chosen = null;
    for (const name of ['phandle', 'linux,phandle']) {
      const property = node.getProperty(name);
      if (!property) continue;
      const value = literalValue(property);
      if (!value) {
        throw new DtsSyntaxError(
          `"${name}" in "${node.path}" must be a literal 32-bit integer`,
          { file: node.file, line: node.line, column: node.column },
        );
      }
      if (value.length !== 4) {
        throw new DtbError(
          `"${name}" in "${node.path}" must be exactly 4 bytes`,
          { path: node.path, property: name },
        );
      }
      const phandle = readUint32(value);
      if (phandle === 0 || phandle === 0xffffffff) {
        throw new DtbError(
          `"${name}" in "${node.path}" uses reserved phandle value 0x${phandle.toString(16)}`,
          { path: node.path, property: name },
        );
      }
      if (chosen !== null && chosen !== phandle) {
        throw new DtbError(
          `"${node.path}" has conflicting phandle and linux,phandle values`,
          { path: node.path },
        );
      }
      chosen = phandle;
    }
    if (chosen === null) return;
    const existing = usedPhandles.get(chosen);
    if (existing && existing !== node) {
      throw new DtbError(
        `phandle 0x${chosen.toString(16)} is used by both "${existing.path}" and "${node.path}"`,
        { phandle: chosen },
      );
    }
    usedPhandles.set(chosen, node);
    node.phandle = chosen;
  });

  let nextPhandle = 1;
  const referenced = new Set();
  /** @type {Array<[DeviceTreeNode, import('./tree.js').DeviceTreeProperty]>} */
  const properties = [];
  tree.walk((node) => {
    for (const property of node.propertyList) properties.push([node, property]);
  });

  for (const [_node, property] of properties) {
    if (!property.parts) continue;
    const chunks = [];
    for (const part of property.parts) {
      if (part instanceof Uint8Array) {
        chunks.push(part);
        continue;
      }
      const target = resolveReference(tree, part.ref);
      referenced.add(target);
      let phandle = target.phandle;
      if (phandle === null) {
        while (usedPhandles.has(nextPhandle)) nextPhandle++;
        if (nextPhandle >= 0xffffffff) {
          throw new DtbError('ran out of phandle values');
        }
        phandle = nextPhandle++;
        usedPhandles.set(phandle, target);
        target.phandle = phandle;
        target.addProperty('phandle', uint32Bytes(phandle));
      }
      chunks.push(uint32Bytes(phandle));
    }
    property.value = concatBytes(...chunks);
    property.parts = null;
  }

  // /omit-if-no-ref/ removes nodes that nothing references. Keep every ancestor
  // of a referenced node so its path remains valid.
  const keep = new Set();
  for (const node of referenced) {
    for (let current = node; current; current = current.parent) keep.add(current);
  }
  const remove = [];
  tree.walk((node) => {
    if (node !== tree.root && node.omitIfNoRef && !keep.has(node)) remove.push(node);
  });
  remove.sort((a, b) => depth(b) - depth(a));
  for (const node of remove) node.parent?.removeChild(node.name);

  tree.rebuildLabels();
  tree.finalized = true;
  return tree;
}
