/**
 * Torque layout and instance-type assignment.
 *
 * This mirrors the parts of V8's `type-visitor.cc`, `types.cc` and
 * `instance-type-generator.cc` that determine object layouts, field sizes and
 * instance-type ranges.  The results are attached to the model built by
 * `program.ms`; generators only read them.
 */

/* ------------------------------------------------------------------------- *
 * Residue classes
 * ------------------------------------------------------------------------- */

const MAX_MODULUS_LOG2 = 64;

/** @param {number} n */
function trailingZeros(n) {
  let count = 0;
  let value = n;
  while (value !== 0 && value % 2 === 0) {
    value /= 2;
    count++;
  }
  return count;
}

/**
 * A congruence class of integers modulo a power of two.  V8 uses these to keep
 * track of partially known offsets (for example, the size of a class with an
 * indexed field whose length is not a literal).
 */
export class ResidueClass {
  /**
   * @param {number} value
   * @param {number} [modulusLog2]
   */
  constructor(value, modulusLog2 = MAX_MODULUS_LOG2) {
    this.modulusLog2 = Math.min(modulusLog2, MAX_MODULUS_LOG2);
    this.value =
      this.modulusLog2 < MAX_MODULUS_LOG2
        ? value % 2 ** this.modulusLog2
        : value;
  }

  /** The class of all integers. */
  static unknown() {
    return new ResidueClass(0, 0);
  }

  /** @returns {number|null} */
  singleValue() {
    return this.modulusLog2 === MAX_MODULUS_LOG2 ? this.value : null;
  }

  /** @param {ResidueClass} other */
  add(other) {
    return new ResidueClass(
      this.value + other.value,
      Math.min(this.modulusLog2, other.modulusLog2),
    );
  }

  /** @param {ResidueClass} other */
  mul(other) {
    return new ResidueClass(
      this.value * other.value,
      Math.min(
        this.modulusLog2 + other.alignmentLog2(),
        other.modulusLog2 + this.alignmentLog2(),
      ),
    );
  }

  alignmentLog2() {
    return this.value === 0 ? this.modulusLog2 : trailingZeros(this.value);
  }

  alignment() {
    return 2 ** this.alignmentLog2();
  }
}

/* ------------------------------------------------------------------------- *
 * Field size and alignment
 * ------------------------------------------------------------------------- */

/**
 * Reproduce `SizeOf` from types.cc: the number of bytes occupied by a field of
 * this type and the C++ constant used to spell it in generated headers.
 *
 * @param {import('./program.ms').TorqueProgram} program
 * @param {any} type
 * @returns {{size: number, text: string}|null}
 */
export function sizeOf(program, type) {
  if (!type) return null;
  const target = program.target;

  if (program.isSubtypeOf(type, 'Tagged')) {
    return { size: target.taggedSize, text: 'kTaggedSize' };
  }
  if (program.isSubtypeOf(type, 'RawPtr')) {
    return { size: target.rawPtrSize, text: 'kSystemPointerSize' };
  }
  if (program.isSubtypeOf(type, 'ExternalPointer')) {
    return { size: target.externalPointerSize, text: 'kExternalPointerSlotSize' };
  }
  if (program.isSubtypeOf(type, 'CppHeapPointer')) {
    return { size: target.cppHeapPointerSize, text: 'kCppHeapPointerSlotSize' };
  }
  if (program.isSubtypeOf(type, 'TrustedPointer')) {
    return { size: target.trustedPointerSize, text: 'kTrustedPointerSize' };
  }
  if (program.isSubtypeOf(type, 'ProtectedPointer')) {
    return { size: target.protectedPointerSize, text: 'kTaggedSize' };
  }
  if (program.isSubtypeOf(type, 'void')) {
    return { size: 0, text: '0' };
  }
  if (program.isSubtypeOf(type, 'int8')) {
    return { size: 1, text: 'kUInt8Size' };
  }
  if (program.isSubtypeOf(type, 'uint8')) {
    return { size: 1, text: 'kUInt8Size' };
  }
  if (program.isSubtypeOf(type, 'int16')) {
    return { size: 2, text: 'kUInt16Size' };
  }
  if (program.isSubtypeOf(type, 'uint16')) {
    return { size: 2, text: 'kUInt16Size' };
  }
  if (program.isSubtypeOf(type, 'int32')) {
    return { size: 4, text: 'kInt32Size' };
  }
  if (program.isSubtypeOf(type, 'uint32')) {
    return { size: 4, text: 'kInt32Size' };
  }
  if (program.isSubtypeOf(type, 'float64')) {
    return { size: 8, text: 'kDoubleSize' };
  }
  if (program.isSubtypeOf(type, 'intptr')) {
    return { size: target.rawPtrSize, text: 'kIntptrSize' };
  }
  if (program.isSubtypeOf(type, 'uintptr')) {
    return { size: target.rawPtrSize, text: 'kIntptrSize' };
  }

  const struct = program.structSupertype(type);
  if (struct) {
    if (struct.name === 'float64_or_undefined_or_hole') {
      return { size: 8, text: 'kDoubleSize' };
    }
    const size = structPackedSize(program, struct);
    return { size, text: String(size) };
  }
  return null;
}

/**
 * `StructType::PackedSize`: the sum of the sizes of all fields.  Structs are
 * modelled as packed (no padding).
 *
 * @param {import('./program.ms').TorqueProgram} program
 * @param {any} struct
 * @returns {number}
 */
export function structPackedSize(program, struct) {
  if (struct.packedSize !== undefined && struct.packedSize !== null) {
    return struct.packedSize;
  }
  let total = 0;
  for (const field of struct.fields) {
    const size = sizeOf(program, field.type);
    if (!size) {
      fail(
        program,
        struct,
        `fields of type ${typeName(field.type)} are not (yet) supported`,
      );
    }
    total += size.size;
  }
  struct.packedSize = total;
  return total;
}

/**
 * `AlignmentLog2` from types.cc.
 * @param {import('./program.ms').TorqueProgram} program
 * @param {any} type
 * @returns {number}
 */
export function alignmentLog2(program, type) {
  if (!type) return Math.log2(program.target.taggedSize);
  const target = program.target;
  const underlying = program.underlying(type) || type;

  if (underlying.kind === 'struct') {
    if (underlying.name === 'float64_or_undefined_or_hole') {
      return alignmentLog2(program, builtinType(program, 'float64'));
    }
    let result = 0;
    for (const field of underlying.fields) {
      result = Math.max(result, alignmentLog2(program, field.type));
    }
    return result;
  }

  if (underlying.kind === 'abstract') {
    let alignment = null;
    switch (underlying.name) {
      case 'Tagged': alignment = target.taggedSize; break;
      case 'RawPtr': alignment = target.rawPtrSize; break;
      case 'ExternalPointer': alignment = target.externalPointerSize; break;
      case 'CppHeapPointer': alignment = target.cppHeapPointerSize; break;
      case 'TrustedPointer': alignment = target.trustedPointerSize; break;
      case 'ProtectedPointer': alignment = target.protectedPointerSize; break;
      case 'void': alignment = 1; break;
      case 'int8':
      case 'uint8': alignment = 1; break;
      case 'int16':
      case 'uint16': alignment = 2; break;
      case 'int32':
      case 'uint32': alignment = 4; break;
      case 'float64': alignment = 8; break;
      case 'intptr':
      case 'uintptr': alignment = target.rawPtrSize; break;
      default: break;
    }
    if (alignment !== null) {
      alignment = Math.min(alignment, target.taggedSize);
      return Math.log2(alignment);
    }
    return parentAlignmentLog2(program, underlying);
  }

  return parentAlignmentLog2(program, underlying);
}

/** @param {import('./program.ms').TorqueProgram} program @param {any} type */
function parentAlignmentLog2(program, type) {
  const parent = typeParent(program, type);
  if (parent) return alignmentLog2(program, parent);
  return Math.log2(program.target.taggedSize);
}

/** @param {import('./program.ms').TorqueProgram} program @param {any} type */
function typeParent(program, type) {
  const t = program.underlying(type) || type;
  if (!t) return null;
  if (t.kind === 'enum') return t.baseType || null;
  if (t.kind === 'bitfield') return t.parentType || null;
  if (t.kind === 'struct') return null;
  return t.parent || null;
}

/** @param {import('./program.ms').TorqueProgram} program @param {string} name */
function builtinType(program, name) {
  return program.lookupType(name, [], []);
}

/** @param {any} type */
function typeName(type) {
  return type?.name || String(type);
}

/**
 * `Field::ValidateAlignment`: every scalar field must be aligned at its offset,
 * and every struct field is validated recursively.
 *
 * @param {import('./program.ms').TorqueProgram} program
 * @param {any} field
 * @param {{name: string, parent: any, fields: any[], kind: string}} owner
 * @param {ResidueClass} atOffset
 */
function validateAlignment(program, field, owner, atOffset) {
  const struct = program.structSupertype(field.type);
  if (struct && struct.name !== 'float64_or_undefined_or_hole') {
    let offset = atOffset;
    for (const inner of struct.fields) {
      validateAlignment(program, inner, struct, offset);
      const size = sizeOf(program, inner.type);
      offset = offset.add(new ResidueClass(size.size));
    }
    return;
  }
  const required = alignmentLog2(program, field.type);
  if (atOffset.alignmentLog2() < required) {
    fail(
      program,
      field,
      `field ${field.name} at offset ${atOffset.value} is not ` +
        `${2 ** required}-byte aligned.`,
    );
  }
}

/* ------------------------------------------------------------------------- *
 * Struct / bitfield layouts
 * ------------------------------------------------------------------------- */

/**
 * @param {import('./program.ms').TorqueProgram} program
 * @param {any} struct
 */
function computeStructLayout(program, struct) {
  if (struct.layoutComputed) return;
  struct.layoutComputed = true;

  const offset = new ResidueClass(0);
  let current = offset;
  for (const field of struct.fields) {
    field.offset = current.singleValue();
    const size = sizeOf(program, field.type);
    if (size) {
      field.size = size.size;
      field.sizeText = size.text;
      current = current.add(new ResidueClass(size.size));
    } else {
      field.size = null;
      field.sizeText = null;
      current = ResidueClass.unknown();
    }
  }
  struct.size = current;
}

/**
 * @param {import('./program.ms').TorqueProgram} program
 * @param {any} bitfield
 */
function computeBitFieldLayout(program, bitfield) {
  if (bitfield.layoutComputed) return;
  bitfield.layoutComputed = true;

  const parent = bitfield.parentType;
  if (!isAnyUnsignedInteger(program, parent)) {
    fail(
      program,
      bitfield,
      `Bitfield struct must extend from an unsigned integer type, not ` +
        `${typeName(parent)}`,
    );
  }
  const parentSize = sizeOf(program, parent);
  if (!parentSize) {
    fail(
      program,
      bitfield,
      `Cannot determine size of bitfield struct ${bitfield.name} because of ` +
        `unsized parent type ${typeName(parent)}`,
    );
  }
  const totalBits = 8 * parentSize.size;
  let offset = 0;
  for (const field of bitfield.fields) {
    if (!isAllowedAsBitField(program, field.type)) {
      fail(program, field, `Type not allowed as bitfield: ${field.name}`);
    }
    let fieldTypeSize = 0;
    if (program.isSubtypeOf(field.type, 'bool')) {
      fieldTypeSize = 1;
    } else {
      const size = sizeOf(program, field.type);
      if (!size) {
        fail(program, field, `Size unknown for type ${typeName(field.type)}`);
      }
      fieldTypeSize = 8 * size.size;
    }
    if (field.bits < 1 || field.bits > fieldTypeSize) {
      fail(program, field, `Invalid number of bits for ${field.name}`);
    }
    field.offset = offset;
    offset += field.bits;
    if (offset > totalBits) {
      fail(program, bitfield, `Too many total bits in ${bitfield.name}`);
    }
  }
  bitfield.totalBits = totalBits;
  bitfield.usedBits = offset;
}

/** @param {import('./program.ms').TorqueProgram} program @param {any} type */
function isAnyUnsignedInteger(program, type) {
  const t = program.underlying(type) || type;
  if (!t) return false;
  return (
    t.name === 'uint32' ||
    t.name === 'uint31' ||
    t.name === 'uint16' ||
    t.name === 'uint8' ||
    t.name === 'uintptr'
  );
}

/** @param {import('./program.ms').TorqueProgram} program @param {any} type */
function isAllowedAsBitField(program, type) {
  if (program.bitfieldSupertype(type)) return false;
  return (
    program.isSubtypeOf(type, 'uintptr') ||
    program.isSubtypeOf(type, 'intptr') ||
    program.isSubtypeOf(type, 'uint32') ||
    program.isSubtypeOf(type, 'int32') ||
    program.isSubtypeOf(type, 'bool')
  );
}

/* ------------------------------------------------------------------------- *
 * Class layouts
 * ------------------------------------------------------------------------- */

/**
 * @param {import('./program.ms').TorqueProgram} program
 * @param {any} cls
 */
function computeClassLayout(program, cls) {
  if (cls.layoutComputed) return;
  cls.layoutComputed = true;

  const superClass = cls.superClass;
  let classOffset = new ResidueClass(0);
  let headerSize = 0;
  if (superClass) {
    computeClassLayout(program, superClass);
    classOffset = superClass.size || new ResidueClass(0);
    headerSize = superClass.headerSize || 0;
  }

  for (const field of cls.fields) {
    field.owner = cls;
    field.offset = classOffset.singleValue();
    const info = sizeOf(program, field.type);
    if (!info) {
      fail(
        program,
        field,
        `fields of type ${typeName(field.type)} are not (yet) supported`,
      );
    }
    field.size = info.size;
    field.sizeText = info.text;
    let fieldSize = new ResidueClass(info.size);

    if (field.index) {
      validateAlignment(
        program,
        field,
        cls,
        classOffset.add(fieldSize.mul(ResidueClass.unknown())),
      );
      if (field.index.kind === 'Int') {
        fieldSize = fieldSize.mul(new ResidueClass(field.index.value));
        field.indexCount = field.index.value;
      } else {
        fieldSize = fieldSize.mul(ResidueClass.unknown());
        field.indexCount = null;
      }
    }

    validateAlignment(program, field, cls, classOffset);
    classOffset = classOffset.add(fieldSize);
    if (classOffset.singleValue() !== null && !cls.isShape) {
      headerSize = classOffset.singleValue();
    }
    if (!field.index && classOffset.singleValue() === null) {
      fail(program, cls, 'Indexed fields have to be at the end of the object');
    }
  }

  if (headerSize <= 0 && !cls.isShape) {
    fail(program, cls, `class ${cls.name} has an empty header`);
  }

  cls.headerSize = headerSize;
  cls.size = classOffset;
  cls.sizeValue = classOffset.singleValue();
}

/* ------------------------------------------------------------------------- *
 * Instance types
 * ------------------------------------------------------------------------- */

function instanceTypeNode(type) {
  return {
    type,
    children: [],
    start: Number.MAX_SAFE_INTEGER,
    end: Number.MIN_SAFE_INTEGER,
    value: -1,
    numValues: 0,
    numOwnValues: 0,
  };
}

/**
 * @param {import('./program.ms').TorqueProgram} program
 * @returns {any|null}
 */
function buildInstanceTypeTree(program) {
  const mapByType = new Map();
  const unparented = [];
  for (const cls of program.classes) {
    if ((cls.genericParameters || []).length) continue;
    if (mapByType.has(cls)) continue;
    const node = instanceTypeNode(cls);
    mapByType.set(cls, node);
    unparented.push(node);
  }

  let root = null;
  for (const node of unparented) {
    const parent = node.type.superClass;
    if (!parent || !mapByType.has(parent)) {
      if (root) {
        fail(
          program,
          node.type,
          `Expected only one root class type. Found: ${root.type.name} and ` +
            node.type.name,
        );
      }
      root = node;
    } else {
      mapByType.get(parent).children.push(node);
    }
  }
  return root;
}

/** @param {any} root */
function propagateInstanceTypeConstraints(root) {
  for (const child of root.children) {
    propagateInstanceTypeConstraints(child);
    if (child.start < root.start) root.start = child.start;
    if (child.end > root.end) root.end = child.end;
    root.numValues += child.numValues;
  }

  const type = root.type;
  if (!type.isAbstract && !type.hasSameInstanceTypeAsParent) {
    root.numOwnValues = 1;
  }
  root.numValues += root.numOwnValues;

  const reserveBits = type.reserveInstanceTypeBits;
  if (reserveBits !== -1) {
    root.children = [];
    root.numValues = 2 ** reserveBits;
    root.numOwnValues = root.numValues;
    root.start = 0;
    root.end = root.numValues - 1;
  }

  const value = type.instanceTypeValue;
  if (value !== -1) {
    if (root.numOwnValues !== 1) {
      fail(
        programOfType(type),
        type,
        `Instance type value requested for abstract class ${type.name}`,
      );
    }
    root.value = value;
    if (value < root.start) root.start = value;
    if (value > root.end) root.end = value;
  }
}

// `propagateInstanceTypeConstraints` is called without a program argument in
// the recursive implementation; keep a binding for the error path.
let activeProgram = null;
function programOfType() {
  return activeProgram;
}

/** @param {any} node @param {number} startValue */
function selectOwnValues(node, startValue) {
  if (node.value === -1) {
    node.value = startValue;
  } else if (node.value < startValue) {
    fail(
      programOfType(),
      node.type,
      `Failed to assign instance type ${node.value} to ${node.type.name}`,
    );
  }
  return node.value + node.numOwnValues;
}

/** @param {any} a @param {any} b */
function compareUnconstrained(a, b) {
  if (a.numValues !== b.numValues) return b.numValues - a.numValues;
  return a.type.name < b.type.name ? -1 : a.type.name > b.type.name ? 1 : 0;
}

/**
 * @param {any} root
 * @param {number} startValue
 * @returns {number}
 */
function solveInstanceTypeConstraints(root, startValue) {
  if (root.start < startValue) {
    fail(
      programOfType(),
      root.type,
      `Failed to assign instance type ${root.start} to ${root.type.name}`,
    );
  }

  let lowestChild = null;
  let highestChild = null;
  const constrained = [];
  const unconstrained = [];
  for (const child of root.children) {
    if (child.type.highestInstanceTypeWithinParent) {
      if (highestChild) {
        fail(
          programOfType(),
          child.type,
          `Two classes requested to be the highest instance type: ` +
            `${highestChild.type.name} and ${child.type.name} within range ` +
            `for parent class ${root.type.name}`,
        );
      }
      if (child.type.lowestInstanceTypeWithinParent) {
        fail(
          programOfType(),
          child.type,
          `Class requested to be both highest and lowest instance type ` +
            `within its parent range: ${child.type.name}`,
        );
      }
      highestChild = child;
    } else if (child.type.lowestInstanceTypeWithinParent) {
      if (lowestChild) {
        fail(
          programOfType(),
          child.type,
          `Two classes requested to be the lowest instance type: ` +
            `${lowestChild.type.name} and ${child.type.name} within range ` +
            `for parent class ${root.type.name}`,
        );
      }
      lowestChild = child;
    } else if (child.start > child.end) {
      unconstrained.push(child);
    } else {
      constrained.push(child);
    }
  }
  root.children = [];

  constrained.sort((a, b) => a.start - b.start);
  unconstrained.sort(compareUnconstrained);

  let ownTypePending = root.numOwnValues > 0;

  if (lowestChild) {
    startValue = solveInstanceTypeConstraints(lowestChild, startValue);
    root.children.push(lowestChild);
  }

  for (const constrainedChild of constrained) {
    if (ownTypePending) {
      if (
        (root.value !== -1 && root.value < constrainedChild.start) ||
        (root.value === -1 &&
          startValue + root.numOwnValues <= constrainedChild.start)
      ) {
        startValue = selectOwnValues(root, startValue);
        ownTypePending = false;
      }
    }

    for (let i = 0; i < unconstrained.length; ) {
      const child = unconstrained[i];
      if (child.numValues + startValue <= constrainedChild.start) {
        startValue = solveInstanceTypeConstraints(child, startValue);
        root.children.push(child);
        unconstrained.splice(i, 1);
      } else {
        i++;
      }
    }

    startValue = solveInstanceTypeConstraints(constrainedChild, startValue);
    root.children.push(constrainedChild);
  }

  if (ownTypePending) {
    startValue = selectOwnValues(root, startValue);
    ownTypePending = false;
  }

  for (const child of unconstrained) {
    startValue = solveInstanceTypeConstraints(child, startValue);
    root.children.push(child);
  }

  if (highestChild) {
    startValue = solveInstanceTypeConstraints(highestChild, startValue);
    root.children.push(highestChild);
  }

  root.end = startValue - 1;
  root.start = root.children.length === 0 ? startValue : root.children[0].start;
  if (root.value !== -1 && root.value < root.start) {
    root.start = root.value;
  }
  root.numValues = root.end - root.start + 1;
  root.type.instanceType = {
    value: root.value === -1 ? null : root.value,
    start: root.start,
    end: root.end,
    numValues: root.numValues,
    numOwnValues: root.numOwnValues,
  };
  return startValue;
}

/* ------------------------------------------------------------------------- *
 * Public entry points
 * ------------------------------------------------------------------------- */

/**
 * Compute struct, bitfield and class layouts.  Fields on all model types are
 * annotated with offsets/sizes and classes get `headerSize`/`size`.
 *
 * @param {import('./program.ms').TorqueProgram} program
 */
export function computeAllLayouts(program) {
  for (const bitfield of program.bitFieldStructs) {
    computeBitFieldLayout(program, bitfield);
  }
  for (const struct of program.structs) {
    if ((struct.genericParameters || []).length) continue;
    computeStructLayout(program, struct);
  }
  for (const cls of program.classes) {
    if ((cls.genericParameters || []).length) continue;
    computeClassLayout(program, cls);
  }
}

/**
 * Assign instance-type values to every class and build the instance-type tree
 * used to emit `instance-types.h`.
 *
 * @param {import('./program.ms').TorqueProgram} program
 */
export function assignInstanceTypes(program) {
  activeProgram = program;
  try {
    const root = buildInstanceTypeTree(program);
    if (root) {
      propagateInstanceTypeConstraints(root);
      solveInstanceTypeConstraints(root, 0);
      program.instanceTypeTree = root;
    } else {
      program.instanceTypeTree = null;
    }
  } finally {
    activeProgram = null;
  }
}

/* ------------------------------------------------------------------------- *
 * Class helpers used by generators
 * ------------------------------------------------------------------------- */

/** @param {import('./program.ms').TorqueProgram} program @param {any} cls */
export function computeAllFields(program, cls) {
  const result = [];
  if (cls.superClass) result.push(...computeAllFields(program, cls.superClass));
  result.push(...cls.fields);
  return result;
}

/** @param {import('./program.ms').TorqueProgram} program @param {any} cls */
export function computeHeaderFields(program, cls) {
  const result = [];
  for (const field of computeAllFields(program, cls)) {
    if (field.index) break;
    result.push(field);
  }
  return result;
}

/** @param {import('./program.ms').TorqueProgram} program @param {any} cls */
export function computeArrayFields(program, cls) {
  return computeAllFields(program, cls).filter((field) => !!field.index);
}

/** @param {import('./program.ms').TorqueProgram} program @param {any} cls */
export function hasIndexedFields(program, cls) {
  if (cls.fields.some((field) => !!field.index)) return true;
  return cls.superClass ? hasIndexedFields(program, cls.superClass) : false;
}

/** @param {import('./program.ms').TorqueProgram} program @param {any} cls */
export function hasStaticSize(program, cls) {
  if (program.isSubtypeOf(cls, 'JSObject') && !cls.isShape) return false;
  return cls.sizeValue !== null && cls.sizeValue !== undefined;
}

/**
 * Slot kinds: `none`, `strong`, `maybe`, `custom`.
 * @typedef {'none'|'strong'|'maybe'|'custom'} ObjectSlotKind
 */

/**
 * @param {import('./program.ms').TorqueProgram} program
 * @param {ObjectSlotKind[]} slots
 * @param {number} startOffset
 * @param {any[]} fields
 */
function computeSlotKindsHelper(program, slots, startOffset, fields) {
  let offset = startOffset;
  const taggedSize = program.target.taggedSize;
  for (const field of fields) {
    const size = sizeOf(program, field.type);
    if (!size) {
      fail(program, field, `unsupported field type ${typeName(field.type)}`);
    }
    if (size.size === 0) continue;
    const slotIndex = Math.floor(offset / taggedSize);
    const usedSlots = Math.ceil((offset + size.size) / taggedSize);
    while (usedSlots > slots.length) slots.push('none');

    const struct = program.structSupertype(field.type);
    if (struct) {
      computeSlotKindsHelper(program, slots, offset, struct.fields);
    } else {
      let kind;
      if (program.isSubtypeOf(field.type, 'Object')) {
        kind = field.customWeakMarking ? 'custom' : 'strong';
      } else if (program.isSubtypeOf(field.type, 'Tagged')) {
        kind = 'maybe';
      } else {
        kind = 'none';
      }
      slots[slotIndex] = kind;
    }
    offset += size.size;
  }
}

/** @param {import('./program.ms').TorqueProgram} program @param {any} cls */
export function computeHeaderSlotKinds(program, cls) {
  /** @type {ObjectSlotKind[]} */
  const slots = [];
  computeSlotKindsHelper(program, slots, 0, computeHeaderFields(program, cls));
  return slots;
}

/** @param {import('./program.ms').TorqueProgram} program @param {any} cls */
export function computeArraySlotKind(program, cls) {
  /** @type {ObjectSlotKind[]} */
  const slots = [];
  computeSlotKindsHelper(program, slots, 0, computeArrayFields(program, cls));
  if (slots.length === 0) return null;
  slots.sort();
  const first = slots[0];
  const last = slots[slots.length - 1];
  if (first === last) return first;
  if (first === 'strong' && last === 'maybe') return 'maybe';
  fail(
    program,
    cls,
    'Array fields mix types with different GC visitation requirements.',
  );
}

/** @param {import('./program.ms').TorqueProgram} program @param {any} cls */
export function hasNoPointerSlotsExceptMap(program, cls) {
  const header = computeHeaderSlotKinds(program, cls);
  for (let i = 1; i < header.length; i++) {
    if (header[i] !== 'none') return false;
  }
  const array = computeArraySlotKind(program, cls);
  if (array && array !== 'none') return false;
  return true;
}

/** @param {import('./program.ms').TorqueProgram} program @param {any} node @param {string} message */
function fail(program, node, message) {
  if (program && typeof program.fail === 'function') {
    program.fail(node, message);
    return;
  }
  const error = new Error(message);
  error.torqueFile = node?.file || '<torque>';
  error.line = node?.line || node?.decl?.line;
  error.col = node?.col || node?.decl?.col;
  throw error;
}
