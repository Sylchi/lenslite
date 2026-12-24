/**
 * In-memory device-tree model shared by the DTS parser, DTB encoder and DTB
 * decoder.
 *
 * The model is deliberately small: a node has a name, an ordered property map,
 * an ordered child map and zero or more labels. Properties hold their literal
 * bytes, exactly as they appear in a flattened tree; a parser may temporarily
 * keep reference markers in `property.parts` until labels have all been seen.
 */

import { DtbError, DtsSyntaxError } from '../errors.js';

/** One property of a device-tree node. */
export class DeviceTreeProperty {
  /**
   * @param {string} name
   * @param {Uint8Array} [value]
   * @param {string[]} [labels]
   */
  constructor(name, value = new Uint8Array(0), labels = []) {
    this.name = name;
    this.value = value;
    this.labels = labels;
    /**
     * Parse-time chunks: `Uint8Array` literals or `{ref, ...}` markers.
     * `finalizeDeviceTree()` replaces this with the resolved byte value.
     * @type {null | Array<Uint8Array | {kind: 'ref', ref: any, file?: string, line?: number, column?: number}>}
     */
    this.parts = null;
  }

  get length() {
    return this.value.length;
  }
}

/** One node of a device tree. The root node has an empty name and no parent. */
export class DeviceTreeNode {
  /**
   * @param {string} [name]
   * @param {DeviceTreeNode|null} [parent]
   */
  constructor(name = '', parent = null) {
    this.name = name;
    this.parent = parent;
    /** @type {string[]} */
    this.labels = [];
    /** @type {Map<string, DeviceTreeProperty>} */
    this.properties = new Map();
    /** @type {Map<string, DeviceTreeNode>} */
    this.children = new Map();
    this.omitIfNoRef = false;
    /** Filled in by finalization for nodes referenced through a phandle. */
    this.phandle = null;
    /**
     * Property names a node-reference body (`&label { ... }`) deletes from the
     * target. Such a body is parsed into a detached tree before the target is
     * known, so deletions are recorded and applied by the merge.
     * @type {Set<string>}
     */
    this.deletedProperties = new Set();
    /**
     * Child names a node-reference body deletes from the target. As with
     * {@link deletedProperties}, the target is unknown while the body parses.
     * @type {Set<string>}
     */
    this.deletedChildren = new Set();
  }

  /** Absolute path (`/`, `/soc`, `/soc/serial@1000`). */
  get path() {
    if (!this.parent) return '/';
    const parent = this.parent.path;
    return parent === '/' ? `/${this.name}` : `${parent}/${this.name}`;
  }

  /** Child nodes in definition order. */
  get childList() {
    return [...this.children.values()];
  }

  /** Properties in definition order. */
  get propertyList() {
    return [...this.properties.values()];
  }

  /** @param {string} name @returns {DeviceTreeNode|undefined} */
  getChild(name) {
    return this.children.get(name);
  }

  /**
   * Add a new child. A literal node body may not define the same child twice;
   * merging an override uses {@link ensureChild} instead.
   *
   * @param {string} name
   * @returns {DeviceTreeNode}
   */
  addChild(name) {
    this.validateChildName(name);
    if (this.children.has(name)) {
      throw new DtbError(
        `duplicate node "${name}" in "${this.path}"`,
        { path: this.path, node: name },
      );
    }
    const child = new DeviceTreeNode(name, this);
    this.children.set(name, child);
    return child;
  }

  /**
   * Return a child, creating it when absent. Used when applying a node
   * reference (`&label { ... }`), where repeated definitions merge.
   *
   * @param {string} name
   * @returns {DeviceTreeNode}
   */
  ensureChild(name) {
    this.validateChildName(name);
    let child = this.children.get(name);
    if (!child) {
      child = new DeviceTreeNode(name, this);
      this.children.set(name, child);
    }
    this.deletedChildren.delete(name);
    return child;
  }

  /** @param {string} name */
  validateChildName(name) {
    if (typeof name !== 'string' || name.length === 0) {
      throw new DtbError(`empty node name under "${this.path}"`, { path: this.path });
    }
    if (name.includes('/')) {
      throw new DtbError(`node name "${name}" contains "/"`, {
        path: this.path,
        node: name,
      });
    }
  }

  /** @param {string} name @returns {DeviceTreeProperty|undefined} */
  getProperty(name) {
    return this.properties.get(name);
  }

  /**
   * Add a property. `replace` is used when a node reference overrides an
   * existing property; a literal node body always rejects duplicates.
   *
   * @param {string} name
   * @param {Uint8Array} value
   * @param {{replace?: boolean, labels?: string[], parts?: any[]}} [opts]
   * @returns {DeviceTreeProperty}
   */
  addProperty(name, value, opts = {}) {
    if (typeof name !== 'string' || name.length === 0) {
      throw new DtbError(`empty property name in "${this.path}"`, { path: this.path });
    }
    if (this.properties.has(name) && !opts.replace) {
      throw new DtbError(
        `duplicate property "${name}" in "${this.path}"`,
        { path: this.path, property: name },
      );
    }
    const property = new DeviceTreeProperty(name, value, opts.labels ?? []);
    if (opts.parts) property.parts = opts.parts;
    this.properties.set(name, property);
    // A later definition cancels an earlier /delete-property/ in an override.
    this.deletedProperties.delete(name);
    return property;
  }

  /** @param {string} name @returns {boolean} */
  removeProperty(name) {
    return this.properties.delete(name);
  }

  /**
   * Record `/delete-property/` inside a node-reference body. The property may
   * live on the target rather than in this detached body, so absence is not an
   * error; the merge applies the deletion.
   *
   * @param {string} name
   */
  deferDeleteProperty(name) {
    this.deletedProperties.add(name);
    this.properties.delete(name);
  }

  /**
   * Record `/delete-node/ name` inside a node-reference body; the child may
   * exist only on the target.
   *
   * @param {string} name
   */
  deferDeleteChild(name) {
    this.deletedChildren.add(name);
    this.children.delete(name);
  }

  /** @param {string} name @returns {boolean} */
  removeChild(name) {
    return this.children.delete(name);
  }

  /**
   * Visit this node and all descendants in pre-order.
   *
   * @param {(node: DeviceTreeNode) => void} visit
   */
  walk(visit) {
    visit(this);
    for (const child of this.children.values()) child.walk(visit);
  }

  /** @returns {DeviceTreeNode[]} */
  descendants() {
    const out = [];
    this.walk((node) => out.push(node));
    return out;
  }
}

/** A complete device tree plus the metadata that lives in the DTB header. */
export class DeviceTree {
  constructor() {
    this.root = new DeviceTreeNode('', null);
    /** @type {Array<[bigint, bigint]>} */
    this.memReserves = [];
    this.bootCpuidPhys = 0;
    this.version = 17;
    this.lastCompVersion = 16;
    /** True when the source declared `/plugin/`. */
    this.plugin = false;
    /** Labels on nodes, used to resolve `&label` and to emit `__symbols__`. */
    this.labels = new Map();
    /** Deferred `/delete-node/ &ref` and `&ref { ... }` operations. */
    this.pendingOps = [];
    this.finalized = false;
  }

  /**
   * @param {string} path
   * @returns {DeviceTreeNode}
   */
  getNodeByPath(path) {
    if (typeof path !== 'string') {
      throw new DtbError('a device-tree path must be a string');
    }
    if (path === '' || path === '/') return this.root;
    if (!path.startsWith('/')) {
      throw new DtbError(`device-tree path must be absolute: "${path}"`, { path });
    }
    const parts = path.slice(1).split('/');
    let node = this.root;
    for (const part of parts) {
      if (part === '') {
        throw new DtbError(`empty component in device-tree path "${path}"`, { path });
      }
      if (part === '.' || part === '..') {
        throw new DtbError(`relative component in device-tree path "${path}"`, { path });
      }
      const child = node.getChild(part);
      if (!child) {
        throw new DtbError(`no node at path "${path}"`, { path, component: part });
      }
      node = child;
    }
    return node;
  }

  /**
   * @param {DeviceTreeNode} node
   * @param {string} label
   * @param {{file?: string, line?: number, column?: number}} [where]
   */
  addLabel(node, label, where = {}) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(label)) {
      throw new DtsSyntaxError(`invalid label "${label}"`, where);
    }
    const existing = this.labels.get(label);
    if (existing && existing !== node) {
      throw new DtsSyntaxError(
        `label "${label}" is already attached to "${existing.path}"`,
        where,
      );
    }
    if (!node.labels.includes(label)) node.labels.push(label);
    this.labels.set(label, node);
  }

  /** @param {string} label @returns {DeviceTreeNode|undefined} */
  nodeForLabel(label) {
    return this.labels.get(label);
  }

  /**
   * Rebuild the label index from node.labels. Used by the DTB decoder after it
   * recovers labels from `__symbols__`, and after override merging.
   */
  rebuildLabels() {
    this.labels.clear();
    this.root.walk((node) => {
      for (const label of node.labels) {
        const existing = this.labels.get(label);
        if (existing && existing !== node) {
          throw new DtbError(
            `label "${label}" is attached to both "${existing.path}" and "${node.path}"`,
            { label },
          );
        }
        this.labels.set(label, node);
      }
    });
  }

  /**
   * Visit every node in pre-order.
   * @param {(node: DeviceTreeNode) => void} visit
   */
  walk(visit) {
    this.root.walk(visit);
  }
}
