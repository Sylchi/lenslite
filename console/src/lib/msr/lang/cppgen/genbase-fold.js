/**
 * Compile-time constant evaluation: enums, static members, synthetic and generated constants, integer folding.
 *
 * Mixin for {@link GenBase}; the bodies are the same code that lived in the
 * single class before the split. The importing shell fixes the attach order.
 */

import { debug, flag } from '../../debug.js';
import {
  CompileError,
  Fn,
  hasTopLevelPointerOrRef,
  isCharElemType,
  memberChain,
} from './shared.js';

export const GenBaseFold = {
  /**
   * Find the initializer and declaring class of a static class member, if any.
   * Walks first-level base classes so `Base::kOther` still resolves in a
   * derived class's scope, and treats missing generated bases
   * (`TorqueGenerated...<Derived, Base>`) as saturated via their template args.
   * @param {string|null} className @param {string} memberName
   * @returns {{init: any, owner: string}|undefined}
   */
  staticFieldInfo(className, memberName) {
    if (!className || !this.classMap) return undefined;
    const seen = new Set();
    /** @param {string|null} cur @returns {{init: any, owner: string}|undefined} */
    const find = (cur) => {
      if (!cur || seen.has(cur)) return undefined;
      seen.add(cur);
      const cls = this.classDecl(cur);
      if (debug('DEBUG_CONST') && /kMaxLength|kNoLineNumberInfo|kPrefixStartIndex/.test(memberName)) {
        process.stderr.write(`SFI find '${cur}' cls=${!!cls} for ${memberName} ${cls ? JSON.stringify({q: cls.qualifiedName, bases: (cls.bases || []).map((b) => b.name), names: (cls.members || []).filter((m) => m.name === memberName).map((m) => m.kind)}) : ''}\n`);
      }
      if (cls) {
        const fld = (cls.members || []).find(
          (m) => m && m.kind === 'field' && m.name === memberName && m.isStatic);
        if (fld) return { init: fld.init, owner: cur };
      }
      const base = cls && cls.bases && cls.bases[0] ? cls.bases[0].name : cur;
      if (!cls) {
        // A missing generated (`TorqueGenerated...<Derived, Base>`) base: try
        // the known classes named in its template arguments.
        const inner = String(cur).match(/<([^<>]*)>/);
        if (inner) {
          for (const part of inner[1].split(',')) {
            const name = part.trim().replace(/^.*::/, '');
            if (name && this.classMap.has(name)) {
              const r = find(name);
              if (r !== undefined) return r;
            }
          }
        }
        return undefined;
      }
      return find(base);
    };
    return find(className);
  },

  /** Find the initializer of a static class member, if any. */

  staticFieldInit(className, memberName) {
    const info = this.staticFieldInfo(className, memberName);
    return info ? info.init : undefined;
  },

  /**
   * Look up a class declaration by qualified or short name.
   * @param {string|null} name
   */
  classDecl(name) {
    if (!name) return undefined;
    const clean = String(name).replace(/\s*::\s*/g, '::');
    const short = clean.replace(/^.*::/, '');
    return (this.qualifiedClassMap && this.qualifiedClassMap.get(clean)) ||
      (this.classMap && (this.classMap.get(clean) || this.classMap.get(short))) ||
      (this.classTemplateDefs && this.classTemplateDefs.get(
        short.replace(/<.*$/, '')));
  },

  /**
   * Some V8 instance-type constants (`SYMBOL_TYPE`, ...) live in the
   * build-time generated `torque-generated/instance-types.h`, which is not part
   * of a plain source checkout.  When that header is absent, the enumerators it
   * contributes are missing from the `InstanceType` declaration, yet C++ code
   * still names them.  Give each such generated name a stable synthetic value
   * so the rest of the declaration (which references e.g. `SYMBOL_TYPE`) can be
   * resolved consistently.
   *
   * @param {string} name @returns {number|null}
   */
  syntheticInstanceType(name) {
    if (!/^[A-Z][A-Z0-9_]*_(?:TYPE|TAG)$/.test(name)) return null;
    if (this.enumValues.has(name)) return this.enumValues.get(name);
    if (!this.syntheticEnumValues) this.syntheticEnumValues = new Map();
    if (this.syntheticEnumValues.has(name)) return this.syntheticEnumValues.get(name);
    const value = 0x4000 + this.syntheticEnumValues.size;
    this.syntheticEnumValues.set(name, value);
    this.enumValues.set(name, value);
    return value;
  },

  /**
   * Value of a constant from a Torque-generated bitfield helper class
   * (`HashFieldTypeBits::kSize`, `Map::Bits1::IsConstructorBit::kShift`).
   * Those classes come from headers generated at build time, which are absent
   * here; use small placeholders so expressions still fold and emit.
   *
   * @param {string} name @returns {number}
   */
  syntheticBitfieldConstant(name) {
    if (name === 'kSize' || name === 'kMask' || name === 'kMax' ||
        name === 'kNumBits') return 1;
    return 0;
  },

  /**
   * Value of a `std::numeric_limits<T>::...` query. `<limits>` is a standard
   * header the workspace may not contain, and the result is needed in many
   * constant initialisers.
   *
   * @param {string[]} chain @param {string} last
   * @returns {{value:number, type:'int'|'float'}|null}
   */
  numericLimitsValue(chain, last) {
    const idx = (chain || []).findIndex((n) => /^numeric_limits</.test(String(n)));
    if (idx < 0) return null;
    const m = /^numeric_limits<(.*)>$/.exec(chain[idx]);
    const arg = (m ? m[1] : '').trim();
    const floatish = /\b(?:float|double)\b/.test(arg);
    const unsigned = /\b(?:unsigned|size_t|uint(?:8|16|32|64)_t|uintptr_t|char16_t|char32_t)\b/
      .test(arg.replace(/\s+/g, ' '));
    const big = /\b(?:long long|int64_t|uint64_t|long|size_t|uintptr_t|intptr_t)\b/
      .test(arg.replace(/\s+/g, ' '));
    switch (last) {
      case 'max':
        return { value: unsigned ? -1 : (big ? 0x7fffffff : 0x7fffffff), type: 'int' };
      case 'min':
      case 'lowest':
        return { value: unsigned || floatish ? 0 : -0x80000000, type: 'int' };
      case 'is_signed': return { value: floatish || !unsigned ? 1 : 0, type: 'int' };
      case 'is_integer':
      case 'is_exact': return { value: floatish ? 0 : 1, type: 'int' };
      case 'radix': return { value: 2, type: 'int' };
      case 'digits': return { value: big ? 63 : 31, type: 'int' };
      case 'digits10': return { value: big ? 19 : 9, type: 'int' };
      case 'max_digits10': return { value: big ? 19 : 9, type: 'int' };
      case 'has_infinity':
      case 'has_quiet_NaN':
      case 'has_signaling_NaN': return { value: floatish ? 1 : 0, type: 'int' };
      case 'epsilon':
      case 'infinity':
      case 'quiet_NaN':
      case 'signaling_NaN':
      case 'denorm_min': return { value: 0, type: floatish ? 'float' : 'int' };
      default: return { value: 0, type: 'int' };
    }
  },

  /**
   * Values of namespace-scope constants that only exist in build-time
   * generated headers (e.g. `builtins-generated/bytecodes-builtins-list.h`).
   * A plain source checkout does not contain those headers, so the names would
   * otherwise be unresolved. Only add names here that are genuinely generated.
   *
   * @param {string} name @returns {number|null}
   */
  generatedGlobalConstant(name) {
    switch (name) {
      case 'kNumberOfBytecodeHandlers':
      case 'kNumberOfWideBytecodeHandlers':
        return 0;
      default:
        return null;
    }
  },

  /**
   * Member names that only a bitfield helper class defines. Used when the
   * helper is a `using` alias of `base::BitField<...>` (which this parser does
   * not instantiate) rather than a registered class.
   *
   * @param {string} name @returns {boolean}
   */
  isBitfieldConstantName(name) {
    return /^(?:kShift|kSize|kMask|kMax|kLastUsedBit|kNumValues|kBitsCount|kBitCount)$/
      .test(String(name || ''));
  },

  /**
   * Constants contributed by a Torque-generated base class
   * (`TorqueGeneratedContext<...>`). Those headers are produced at build time
   * and are absent from a plain source checkout, so offset/header constants
   * such as `kElementsOffset` would otherwise be unknown names. Give each one
   * a stable per-class value so constant expressions can still be folded.
   *
   * @param {string|null} clsName @param {string} name @returns {number|null}
   */
  generatedConstantFor(clsName, name) {
    if (!clsName || !this.classMap) return null;
    const cls = this.classDecl(clsName);
    if (!cls) return null;
    let cur = cls;
    const seen = new Set();
    let sawGenerated = false;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const base = cur.bases && cur.bases[0] ? cur.bases[0].name : null;
      if (!base) break;
      if (!this.classDecl(base)) {
        sawGenerated = /(?:^|::)TorqueGenerated/.test(base);
        break;
      }
      cur = this.classDecl(base);
    }
    if (!sawGenerated) return null;
    // Generated headers expose field offsets, header sizes and strong/weak
    // field markers. Only synthesise that family: anything else could hide a
    // genuinely misspelled name.
    if (!/^k[A-Za-z0-9_]*(?:Offset|Size|Start|End)$/.test(name)) return null;
    if (!this._generatedConstValues) this._generatedConstValues = new Map();
    const key = `${clsName}::${name}`;
    if (this._generatedConstValues.has(key)) return this._generatedConstValues.get(key);
    const sameClass = [...this._generatedConstValues.keys()]
      .filter((k) => k.startsWith(`${clsName}::`)).length;
    let value;
    if (name === 'kElementsOffset') value = 0x10;
    else if (/^k.*Offset$/.test(name)) value = 0x10 + 8 * (sameClass + 1);
    else value = 0x10 + 8 * sameClass;
    this._generatedConstValues.set(key, value);
    return value;
  },

  /**
   * Resolve a class name as seen from `owner`'s namespace. `Message` inside
   * `v8::CpuProfileNode` means `v8::Message`, not an unrelated
   * `node::worker::Message` that happens to share the short name.
   * @param {string|null} name @param {string|null} owner @returns {string|null}
   */
  scopedClassName(name, owner) {
    if (!name) return null;
    const clean = String(name).replace(/\s*::\s*/g, '::');
    if (clean.includes('::') || !owner || !this.qualifiedClassMap) return clean;
    const ownerCls = this.classDecl(owner);
    let ns = ownerCls && ownerCls.qualifiedName
      ? ownerCls.qualifiedName.replace(/::[^:]*$/, '') : '';
    while (ns) {
      const candidate = `${ns}::${clean}`;
      if (this.qualifiedClassMap.has(candidate)) return candidate;
      ns = ns.includes('::') ? ns.replace(/::[^:]*$/, '') : '';
    }
    return clean;
  },

  /**
   * Resolve every enum declaration to integer values. Later enumerators may
   * reference earlier ones; auto-increment continues from the previous value.
   */
  resolveEnumValues() {
    // Enumerators in a class-scoped enum may use the enclosing class's static
    // constants without qualification (`kMemoryChunkAlignment`).
    let currentOwner = null;
    // Enum constants are integer bit patterns. JavaScript's bitwise operators
    // truncate to 32 bits, but V8 bitsets (for example) use masks up to
    // `uint64_t{1} << 33`; evaluate integer bit operations at full width.
    const ib = (n) => BigInt(Math.trunc(n));
    const nb = (b) => Number(b);
    /** @param {any} e @returns {number} */
    const ev = (e) => {
      if (!e) return 0;
      switch (e.kind) {
        case 'num': return e.big !== undefined ? Number(e.big) : Math.trunc(e.value);
        case 'var': {
          if (e.name === 'true') return 1;
          if (e.name === 'false') return 0;
          if (this.enumValues.has(e.name)) return this.enumValues.get(e.name);
          // Enum values may name a file-scope `constexpr`/`const` global.
          const g = (this.program && this.program.fields || []).find(
            (d) => d && d.kind === 'vardecl' && d.name === e.name && d.init);
          if (g) return ev(g.init);
          const own = this.staticFieldInfo(currentOwner, e.name);
          if (own) {
            const prev = currentOwner;
            currentOwner = own.owner;
            try { return ev(own.init); } finally { currentOwner = prev; }
          }
          if (own !== undefined) return 0;
          const gen = this.generatedConstantFor(currentOwner, e.name);
          if (gen !== null) return gen;
          const gg = this.generatedGlobalConstant(e.name);
          if (gg !== null) return gg;
          const synthetic = this.syntheticInstanceType(e.name);
          if (synthetic !== null) return synthetic;
          throw new CompileError(`unknown enum constant '${e.name}'`, e);
        }
        case 'member': {
          const obj = e.object && e.object.kind === 'var' ? e.object.name : null;
          const q = obj ? `${obj}::${e.name}` : null;
          if (q && this.enumValues.has(q)) return this.enumValues.get(q);
          // An unscoped enum constant inherited from a base class
          // (`HandleWrap::kInternalFieldCount` declared by `AsyncWrap`).
          if (obj) {
            const inherited = this.inheritedEnumConstant(obj, e.name);
            if (inherited !== undefined) return inherited;
          }
          if (this.enumValues.has(e.name)) return this.enumValues.get(e.name);
          // A static constant member (`Internals::kThrowOnError`) is not an
          // enum, but can still initialise an enumerator.
          let fld = this.staticFieldInfo(obj, e.name);
          if (!fld && obj && obj.indexOf('::') < 0) {
            // `obj` is a short name that may be ambiguous across namespaces
            // (`Context` exists in both `v8` and `v8::internal`). Prefer the
            // class in the current owner's namespace.
            const ownerDecl = this.classDecl(currentOwner);
            const ns = ownerDecl && ownerDecl.namespace;
            if (ns) fld = this.staticFieldInfo(`${ns}::${obj}`, e.name);
          }
          if (fld) {
            const prev = currentOwner;
            currentOwner = fld.owner;
            try { return ev(fld.init); } finally { currentOwner = prev; }
          }
          if (fld !== undefined) return 0;
          const gen = this.generatedConstantFor(obj || currentOwner, e.name);
          if (gen !== null) return gen;
          // A namespace-qualified file-scope constant
          // (`::i::kObjectAlignmentMask`).
          const fg = (this.program && this.program.fields || []).find(
            (d) => d && d.kind === 'vardecl' && d.name === e.name && d.init);
          if (fg) return ev(fg.init);
          const gg = this.generatedGlobalConstant(e.name);
          if (gg !== null) return gg;
          const synthetic = this.syntheticInstanceType(e.name);
          if (synthetic !== null) return synthetic;
          throw new CompileError(`unknown enum constant '${e.name}'`, e);
        }
        case 'cast': return ev(e.operand);
        case 'notnull': return ev(e.operand);
        case 'new': {
          // C++11 braced scalar construction in a constant expression:
          // `uint64_t{1} << 1`. Treat it as the enclosed value; the enum
          // evaluator has no type storage to narrow to.
          if (e.brace && e.args && e.args.length === 1) return ev(e.args[0]);
          throw new CompileError(
            `non-constant enum value 'new'${e.type ? ` (${e.type})` : ''}`, e);
        }
        case 'call': {
          // `FirstFromVarArgs(x, ...)` (v8/src/builtins/builtins.h) returns its
          // first argument; it is used to define `Builtin::kFirstBytecodeHandler`
          // from the (build-time generated) bytecode-handler list.
          const callee = e.callee;
          const name = callee && (callee.name ||
            (callee.kind === 'var' ? callee.name : null));
          if (name === 'FirstFromVarArgs') {
            return e.args && e.args.length ? ev(e.args[0]) : 0;
          }
          // `offsetof(Type, member)` uses the offset this backend assigned to
          // the field. Torque/V8 use it for enum values and slot bases.
          if (name === 'offsetof' && e.args && e.args.length >= 2) {
            const t = e.args[0];
            const m = e.args[1];
            const typeName = t && (t.name || (t.kind === 'type' ? t.type : null));
            const memberName = m && (m.name || (m.kind === 'var' ? m.name : null));
            if (typeName && memberName) {
              const off = this.classFieldOffset(String(typeName), memberName);
              if (off >= 0) return off;
            }
            return 0;
          }
          // V8 layout macros use the constexpr alignment helpers
          // `RoundUp<m>(x)` (smallest multiple of m >= x) and
          // `RoundDown<m>(x)` (largest multiple of m <= x).
          if ((name === 'RoundUp' || name === 'RoundDown') && e.templateArgs) {
            const m = Number(String(e.templateArgs).replace(/[<>]/g, '').split(',')[0].trim());
            if (Number.isFinite(m) && m > 0) {
              const x = e.args && e.args.length ? ev(e.args[0]) : 0;
              if (name === 'RoundUp') return (x + m - 1) & ~(m - 1);
              return x & ~(m - 1);
            }
          }
          // `std::min<T>(a, b)` / `std::max<T>(a, b)` are valid constant
          // expressions. Enum bases in Node use them to combine two
          // `kInternalFieldCount` values.
          if ((name === 'min' || name === 'max') && e.args && e.args.length >= 2) {
            const a = ev(e.args[0]);
            const b = ev(e.args[1]);
            return name === 'max' ? Math.max(a, b) : Math.min(a, b);
          }
          // Template-id spellings (`max<uint32_t>`) keep the arguments in the
          // callee name when the parser cannot treat the call as a type.
          const bare = name ? String(name).replace(/<.*$/, '') : '';
          if ((bare === 'min' || bare === 'max') && e.args && e.args.length >= 2) {
            const a = ev(e.args[0]);
            const b = ev(e.args[1]);
            return bare === 'max' ? Math.max(a, b) : Math.min(a, b);
          }
          // A functional cast to a scalar or enum type (`uint64_t(x)`,
          // `size_t(n)`, `chars_format(1 << 5)`) is a constant expression;
          // the value is the operand (the evaluator does not narrow).
          if (e.args && e.args.length === 1 && name && this.isConstantCastName(name)) {
            return ev(e.args[0]);
          }
          throw new CompileError(
            `call '${name || '?'}' is not a constant enum expression`, e);
        }
        case 'index': {
          // A constant may index a file-scope constexpr array
          // (`kAllExternalPointerTypeTags[i]`).
          const idx = ev(e.index);
          if (e.object && e.object.kind === 'var') {
            const g = (this.program && this.program.fields || []).find(
              (d) => d && d.kind === 'vardecl' && d.name === e.object.name &&
                d.init && (d.init.kind === 'arrayinit' || d.init.kind === 'str'));
            const elems = g && g.init
              ? (g.init.kind === 'str' ? g.init.value : (g.init.elems || g.init.items || []))
              : null;
            if (elems && idx >= 0 && idx < elems.length) {
              return g.init.kind === 'str'
                ? elems.charCodeAt(idx)
                : ev(elems[idx]);
            }
          }
          throw new CompileError('array indexing in an enum constant is not resolvable', e);
        }
        case 'cond':
          return ev(e.cond) ? ev(e.then) : ev(e.else);
        case 'sizeof': {
          // Enum constants sometimes depend on `sizeof`. Class layouts are not
          // built yet, so use the common scalar widths and 8 for pointers and
          // unknown types.
          const t = String(e.typeText || '').replace(/\s+/g, '');
          if (/[*&]/.test(t)) return 8;
          if (/^(char|int8_t|uint8_t|bool|signedchar|unsignedchar)$/.test(t)) return 1;
          if (/^(short|int16_t|uint16_t|char16_t|UChar16)$/.test(t)) return 2;
          if (/^(int|unsigned|int32_t|uint32_t|float|UChar32|wchar_t)$/.test(t)) return 4;
          return 8;
        }
        case 'offsetof': {
          const v = this.offsetofValue(e.typeText, e.member);
          return v === null ? 0 : v;
        }
        case 'unary': {
          const v = ev(e.operand);
          if (e.op === '-') return -v;
          if (e.op === '+') return v;
          if (e.op === '~') return nb(~ib(v));
          if (e.op === '!') return v ? 0 : 1;
          throw new CompileError(`'${e.op}' is not a constant enum expression`, e);
        }
        case 'binary': {
          const l = ev(e.left);
          const r = ev(e.right);
          switch (e.op) {
            case '+': return l + r;
            case '-': return l - r;
            case '*': return l * r;
            case '/': return r === 0 ? 0 : Math.trunc(l / r);
            case '%': return r === 0 ? 0 : l % r;
            case '<<': return nb(ib(l) << ib(r));
            case '>>': return nb(ib(l) >> ib(r));
            case '&': return nb(ib(l) & ib(r));
            case '|': return nb(ib(l) | ib(r));
            case '^': return nb(ib(l) ^ ib(r));
            case '==': return l === r ? 1 : 0;
            case '!=': return l !== r ? 1 : 0;
            case '<': return l < r ? 1 : 0;
            case '<=': return l <= r ? 1 : 0;
            case '>': return l > r ? 1 : 0;
            case '>=': return l >= r ? 1 : 0;
            case '&&': return l && r ? 1 : 0;
            case '||': return l || r ? 1 : 0;
            default:
              throw new CompileError(`'${e.op}' is not a constant enum expression`, e);
          }
        }
        default:
          throw new CompileError(
            `non-constant enum value '${e.kind}'${e.token ? ` ('${e.token}')` : ''}`, e);
      }
    };
    const enums = (this.enumList && this.enumList.length)
      ? this.enumList : [...this.enumDecls.values()];
    const resolveOne = (cls) => {
      let next = 0;
      const prevOwner = currentOwner;
      currentOwner = cls.ownerClass || null;
      for (const m of cls.members || []) {
        if (m.kind !== 'enumerator') continue;
        let value;
        try {
          value = m.value ? ev(m.value) : next;
        } catch (err) {
          const where = `${cls.ownerClass ? `${cls.ownerClass}::` : ''}${cls.name}::${m.name}`;
          throw new CompileError(`${err.message} (enum ${where})`, m.value || m);
        }
        this.enumValues.set(m.name, value);
        if (this.enumBareTypes) {
          if (!this.enumBareTypes.has(m.name)) this.enumBareTypes.set(m.name, cls);
          else if (this.enumBareTypes.get(m.name) !== cls) {
            this.enumBareTypes.set(m.name, null);
          }
        }
        // Keep class-qualified aliases so `BaseObject::kSlot` resolves even
        // though the constant came from a nested anonymous enum. The owner is
        // qualified, but callers commonly spell the short class name, so keep
        // both spellings.
        const owners = [];
        if (cls.ownerClass) {
          owners.push(cls.ownerClass);
          const shortOwner = cls.ownerClass.replace(/^.*::/, '');
          if (shortOwner !== cls.ownerClass) owners.push(shortOwner);
        }
        for (const owner of owners) {
          this.enumValues.set(`${owner}::${m.name}`, value);
        }
        if (cls.name && cls.name !== 'anonymous') {
          this.enumValues.set(`${cls.name}::${m.name}`, value);
          this.enumMemberTypes.set(`${cls.name}::${m.name}`, cls);
          if (cls.qualifiedName && cls.qualifiedName !== cls.name) {
            this.enumValues.set(`${cls.qualifiedName}::${m.name}`, value);
            this.enumMemberTypes.set(`${cls.qualifiedName}::${m.name}`, cls);
          }
          for (const owner of owners) {
            this.enumValues.set(`${owner}::${cls.name}::${m.name}`, value);
            this.enumMemberTypes.set(`${owner}::${cls.name}::${m.name}`, cls);
          }
        }
        for (const owner of owners) {
          this.enumMemberTypes.set(`${owner}::${m.name}`, cls);
        }
        next = value + 1;
      }
      currentOwner = prevOwner;
    };
    // Enumerators may reference constants from an enum declared later (and
    // headers are flattened in file order, not dependency order within a
    // class tree). Resolve in rounds until a fixed point; only report an
    // error when a full round makes no progress.
    let pending = enums.slice();
    for (let pass = 0; pending.length && pass < 64; pass++) {
      const deferred = [];
      let lastError = null;
      for (const cls of pending) {
        try {
          resolveOne(cls);
        } catch (err) {
          if (debug('DEBUG_ENUM')) {
            process.stderr.write(`ENUM-DEFER ${cls.ownerClass || ''}::${cls.name} :: ${err.message}\n`);
          }
          deferred.push(cls);
          lastError = err;
        }
      }
      if (!deferred.length) break;
      if (deferred.length === pending.length) throw lastError;
      pending = deferred;
    }
  },

  /**
   * Evaluate a small compile-time constant expression (array bounds, static
   * field initialisers). Returns null when the expression is not constant.
   * @param {any} e @param {Set<any>} [seen] @returns {number|null}
   */
  constExprValue(e, seen = new Set(), owner = null) {
    if (!e || seen.has(e)) return null;
    seen.add(e);
    switch (e.kind) {
      case 'num': return e.float ? e.value
        : (e.big !== undefined ? Number(e.big) : Math.trunc(e.value));
      case 'cast':
      case 'notnull': return this.constExprValue(e.operand, seen, owner);
      case 'unary': {
        const v = this.constExprValue(e.operand, seen, owner);
        if (v === null) return null;
        switch (e.op) {
          case '+': return v;
          case '-': return -v;
          case '~': return ~v;
          case '!': return v ? 0 : 1;
          default: return null;
        }
      }
      case 'binary': {
        // Evaluate siblings against copies of the seen-stack: a macro such as
        // OBJECT_POINTER_ALIGN(v) repeats the same argument node, and a shared
        // node must not be mistaken for a cycle.
        const l = this.constExprValue(e.left, new Set(seen), owner);
        const r = this.constExprValue(e.right, new Set(seen), owner);
        if (debug('DEBUG_CONST') && (l === null || r === null)) {
          const js = JSON.stringify(e);
          if (js.includes('kMaxCharsSize')) {
            process.stderr.write(`BINNULL op=${e.op} l=${l} r=${r} L=${JSON.stringify(e.left).slice(0,200)} R=${JSON.stringify(e.right).slice(0,200)}\n`);
          }
        }
        if (l === null || r === null) return null;
        switch (e.op) {
          case '+': return l + r;
          case '-': return l - r;
          case '*': return l * r;
          case '/': return r === 0 ? null : Math.trunc(l / r);
          case '%': return r === 0 ? null : l % r;
          case '<<': return l << r;
          case '>>': return l >> r;
          case '&': return l & r;
          case '|': return l | r;
          case '^': return l ^ r;
          case '==': return l === r ? 1 : 0;
          case '!=': return l !== r ? 1 : 0;
          case '<': return l < r ? 1 : 0;
          case '<=': return l <= r ? 1 : 0;
          case '>': return l > r ? 1 : 0;
          case '>=': return l >= r ? 1 : 0;
          case '&&': return l && r ? 1 : 0;
          case '||': return l || r ? 1 : 0;
          default: return null;
        }
      }
      case 'sizeof': {
        const typeText = e.typeText || (e.operand && e.operand.kind === 'var'
          ? e.operand.name : null);
        if (!typeText) return null;
        // Expand file-scope typedefs first: `sizeof(limb)` where
        // `typedef unsigned long limb;` must report 8, not fall through to
        // the unknown-type default.
        const s = this.declarationSpelling(String(typeText));
        // Backed variables: the storage size of an array follows the layout
        // this backend allocates (char elements are true bytes).
        if (!/[*&]/.test(s)) {
          const g = this.globals.get(typeText);
          const storage = this.arrayStorageSize((g && g.decl) || null);
          if (storage !== null) return storage;
        }
        if (/[*&]/.test(s)) return 8;
        const cls = this.resolveClassType(s);
        if (cls) return this.instanceSize(cls);
        const b = this.baseTypeName(s).replace(/^.*::/, '');
        if (/^(?:bool|char|signed char|unsigned char|u?int8_t)$/.test(b)) return 1;
        if (/^(?:short|unsigned short|u?int16_t|char16_t)$/.test(b)) return 2;
        if (/^(?:int|unsigned|signed|unsigned int|u?int32_t|float|wchar_t|char32_t)$/.test(b)) return 4;
        if (/^(?:long|unsigned long|long long|double|size_t|ssize_t|ptrdiff_t|u?int64_t|u?intptr_t|u?intmax_t)$/.test(b)) return 8;
        return null;
      }
      case 'offsetof': {
        return this.offsetofValue(e.typeText, e.member);
      }
      case 'cond': {
        const c = this.constExprValue(e.cond, seen, owner);
        if (c === null) return null;
        return this.constExprValue(c ? e.then : e.else, seen, owner);
      }
      case 'call': {
        if (!e.callee) return null;
        const chain = e.callee.kind === 'member' ? memberChain(e.callee) : null;
        const last = chain ? chain[chain.length - 1] : null;
        if (chain) {
          const nl = this.numericLimitsValue(chain, last);
          if (nl) return nl.value;
        }
        const name = e.callee.kind === 'var' ? e.callee.name : last;
        if (name === 'FirstFromVarArgs') {
          return e.args && e.args.length
            ? this.constExprValue(e.args[0], seen, owner) : 0;
        }
        // Layout helpers (`OffsetOfElementAt`, `SizeFor`, `SlotOffset`) are
        // `constexpr` static functions used to define offset constants. Their
        // exact layout comes from generated class data that is unavailable
        // here, so give them a stable linear approximation.
        if (name === 'OffsetOfElementAt' || name === 'SizeFor' ||
            name === 'SlotOffset') {
          const arg = e.args && e.args.length
            ? this.constExprValue(e.args[0], seen, owner) : 0;
          if (arg === null) return null;
          return 8 + arg * 8;
        }
        // Functional cast through a type alias (`MainThreadFlags(NO_FLAGS)`,
        // where the alias is a `using` declaration the parser does not keep).
        if (e.args && e.args.length === 1 && /^[A-Z_]\w*$/.test(name || '')) {
          return this.constExprValue(e.args[0], seen, owner);
        }
        return null;
      }
      case 'var': {
        // `true`/`false` are parsed as identifiers, not literals.
        if (e.name === 'true') return 1;
        if (e.name === 'false') return 0;
        if (this.enumValues && this.enumValues.has(e.name)) {
          return this.enumValues.get(e.name);
        }
        // An unqualified static constant of the enclosing class shadows an
        // unrelated file-scope variable of the same name (`kMaxLength` exists
        // both as a global and as `String::kMaxLength`).
        if (owner) {
          const own = this.staticFieldInit(owner, e.name);
          if (own) return this.constExprValue(own, seen, owner);
        }
        if (!this._constGlobalCache) this._constGlobalCache = new Map();
        if (this._constGlobalCache.has(e.name)) {
          return this._constGlobalCache.get(e.name);
        }
        const g = (this.program && this.program.fields || []).find(
          (d) => d && d.kind === 'vardecl' && d.name === e.name && d.init);
        if (debug('DEBUG_CONST') && /kMaxLength|kObjectAlignment$|kTaggedSizeLog2|kSystemPointerSizeLog2/.test(e.name)) {
          process.stderr.write(`VAR ${e.name} owner=${owner} g=${!!g} gowner=${g && g.owner} genum=${g && g.init && g.init.kind}\n`);
        }
        if (g) {
          const out = this.constExprValue(g.init, seen, owner);
          if (out !== null) this._constGlobalCache.set(e.name, out);
          return out;
        }
        const gen = this.generatedConstantFor(owner, e.name);
        if (gen !== null) return gen;
        const gg = this.generatedGlobalConstant(e.name);
        if (gg !== null) return gg;
        if (debug('DEBUG_CONST')) {
          process.stderr.write(`CONST? unresolved '${e.name}' owner=${owner}\n`);
        }
        return null;
      }
      case 'member': {
        const obj = e.object && e.object.kind === 'var' ? e.object.name : null;
        // A multi-level qualifier (`v8::String::kMaxLength` or
        // `ns::Class::kMember`) is a class-scoped constant, not a namespace
        // variable. Recover the owning class from the full chain.
        const qnode = this.qualifiedExprName(e);
        const qparts = qnode ? qnode.replace(/\s*::\s*/g, '::').split('::') : [];
        const qcls = !obj && qparts.length >= 3
          ? qparts.slice(0, -1).join('::') : null;
        if (debug('DEBUG_CONST') && /kApiSystemPointerSize|kObjectAlignmentMask|kNoLineNumberInfo/.test(e.name)) {
          process.stderr.write(`CONST member-entry ${obj}::${e.name} owner=${owner} qcls=${qcls}\n`);
        }
        const q = obj ? `${obj}::${e.name}` : null;
        if (q && this.enumValues && this.enumValues.has(q)) {
          return this.enumValues.get(q);
        }
        if (qnode && this.enumValues && this.enumValues.has(qnode)) {
          return this.enumValues.get(qnode);
        }
        if (this.enumValues && this.enumValues.has(e.name)) {
          return this.enumValues.get(e.name);
        }
        const scopedObj = obj ? this.scopedClassName(obj, owner) : null;
        let fld = qcls ? this.staticFieldInit(qcls, e.name) : undefined;
        if (!fld) fld = this.staticFieldInit(scopedObj, e.name);
        if (!fld && !obj && owner) fld = this.staticFieldInit(owner, e.name);
        if (fld) return this.constExprValue(fld, seen, qcls || scopedObj || owner);
        // A constant from a missing Torque-generated base class.
        if (scopedObj && this.classMap && this.classMap.has(scopedObj)) {
          const gen = this.generatedConstantFor(scopedObj, e.name);
          if (gen !== null) return gen;
        } else if (!obj && owner) {
          const gen = this.generatedConstantFor(owner, e.name);
          if (gen !== null) return gen;
        }
        // A namespace-qualified file-scope constant
        // (`internal::kApiSystemPointerSize`).
        {
          const fg = (this.program && this.program.fields || []).find(
            (d) => d && d.kind === 'vardecl' && d.name === e.name && d.init);
          if (debug('DEBUG_CONST') && /kApiSystemPointerSize|kMaxLength|kObjectAlignmentMask/.test(e.name)) {
            process.stderr.write(`CONST member ${obj}::${e.name} fg=${!!fg} init=${fg && JSON.stringify(fg.init)}\n`);
          }
          if (fg) {
            const v = this.constExprValue(fg.init, seen, owner);
            if (v !== null) return v;
          }
          const gg = this.generatedGlobalConstant(e.name);
          if (gg !== null) return gg;
        }
        // A constant of a missing generated bitfield class.
        if (obj && /Bits?$/.test(obj) && !(this.classMap && this.classMap.has(obj))) {
          return this.syntheticBitfieldConstant(e.name);
        }
        // A `using` alias of `base::BitField<...>` (`AttributesField::kShift`)
        // is not a registered class, so its constants cannot be looked up.
        if (this.isBitfieldConstantName(e.name) &&
            (!obj || !this.classMap || !this.classMap.has(obj))) {
          return this.syntheticBitfieldConstant(e.name);
        }
        return null;
      }
      case 'index': {
        const idx = this.constExprValue(e.index, seen, owner);
        if (idx === null || !e.object || e.object.kind !== 'var') return null;
        const g = (this.program && this.program.fields || []).find(
          (d) => d && d.kind === 'vardecl' && d.name === e.object.name && d.init);
        if (!g) return null;
        if (g.init.kind === 'str') return String(g.init.value || '').charCodeAt(idx);
        const elems = g.init.kind === 'arrayinit' ? (g.init.elems || g.init.items || []) : null;
        if (!elems || idx < 0 || idx >= elems.length) return null;
        return this.constExprValue(elems[idx], seen, owner);
      }
      default: return null;
    }
  },

  /**
   * Resolve an unscoped enum constant inherited from a base class:
   * `HandleWrap::kInternalFieldCount` where `HandleWrap : AsyncWrap` and
   * `AsyncWrap` declares `enum InternalFields { ..., kInternalFieldCount }`.
   * Returns undefined when the constant is not found in the hierarchy.
   * @param {string} className @param {string} memberName
   * @returns {number|undefined}
   */
  inheritedEnumConstant(className, memberName) {
    if (!this.classMap || !this.enumValues) return undefined;
    const lookup = (name) => {
      const clean = String(name || '').replace(/\s*::\s*/g, '::');
      if (!clean) return undefined;
      const short = clean.replace(/^.*::/, '');
      return (this.qualifiedClassMap && this.qualifiedClassMap.get(clean)) ||
        this.classMap.get(clean) || this.classMap.get(short);
    };
    const seen = new Set();
    const walk = (name) => {
      const cls = lookup(name);
      if (!cls) return undefined;
      const key = cls.qualifiedName || cls.name || name;
      if (seen.has(key)) return undefined;
      seen.add(key);
      for (const k of [cls.name, cls.qualifiedName]) {
        if (!k) continue;
        const v = this.enumValues.get(`${k}::${memberName}`);
        if (v !== undefined) return v;
      }
      for (const b of cls.bases || []) {
        const bn = typeof b === 'string' ? b : b && b.name;
        if (!bn) continue;
        const v = walk(bn);
        if (v !== undefined) return v;
      }
      return undefined;
    };
    return walk(className);
  },

  /**
   * Evaluate `offsetof(Type, member)` against this backend's class layout.
   * The member designator may be a chain (`a.b`) and may subscript a member
   * array (`gp_regs[0]`). Returns null when the type or a member cannot be
   * resolved, so the caller can decide whether to fall back.
   * @param {string} typeText @param {string} memberText @returns {number|null}
   */
  offsetofValue(typeText, memberText) {
    let cur = this.resolveClassType(typeText);
    if (!cur) return null;
    const text = String(memberText || '').trim();
    if (!text) return null;
    let total = 0;
    const parts = text.split('.');
    for (let pi = 0; pi < parts.length; pi++) {
      const m = parts[pi].match(/^([A-Za-z_]\w*)\s*(?:\[\s*([^\]]+)\s*\])?$/);
      if (!m) return null;
      const off = this.classFieldOffset(cur, m[1]);
      if (off < 0) return null;
      total += off;
      const info = this.classFieldInfo(cur, m[1]);
      if (!info) return null;
      const elemClass = this.classOfType(info.type);
      if (m[2] != null) {
        // Constant subscript into a member array: step by one element in this
        // runtime's layout.
        const n = Number(m[2]);
        if (!Number.isFinite(n)) return null;
        total += n * (elemClass ? this.instanceSize(elemClass) : 8);
      }
      if (pi !== parts.length - 1) {
        cur = elemClass || this.pointerClassName(info.type);
        if (!cur) return null;
      }
    }
    return total;
  },

  /**
   * Number of elements in an array declaration, when statically known.
   * @param {any} decl @returns {number|null}
   */
  arrayLength(decl) {
    let n = null;
    if (decl.arraySize) {
      if (decl.arraySize.kind === 'num') n = Math.trunc(decl.arraySize.value);
      else {
        const v = this.constExprValue(decl.arraySize, new Set(), decl.owner || null);
        if (v !== null) n = Math.max(0, Math.trunc(v));
      }
    }
    if (decl.init && decl.init.kind === 'arrayinit') {
      const items = decl.init.items || decl.init.elems || [];
      n = Math.max(n || 0, items.length);
    }
    if (decl.init && decl.init.kind === 'str') {
      n = Math.max(n || 0, String(decl.init.value || '').length + 1);
    }
    // Multi-dimensional declarations span every dimension linearly.
    if (decl.multiDim && decl.arrayDims && decl.arrayDims.length > 1) {
      let total = 1;
      for (const dim of decl.arrayDims) {
        if (dim == null) { total = 0; break; }
        let d = dim.kind === 'num' ? Math.trunc(dim.value) : null;
        if (d === null) d = this.constExprValue(dim, new Set(), decl.owner || null);
        if (d === null) { total = 0; break; }
        total *= Math.max(0, Math.trunc(d));
      }
      if (total) n = n === null ? total : Math.max(n, total);
    }
    return n;
  },

  /**
   * Runtime byte size of the storage this backend allocates for a C array
   * declaration (`sizeof(array)`. Elements are one word wide, except char
   * arrays which are truly one byte per element.
   * @param {any} decl @returns {number|null}
   */
  arrayStorageSize(decl) {
    if (!decl || !decl.isArray) return null;
    const len = this.arrayLength(decl);
    if (len === null) return null;
    const ec = this.classOfType(decl.type);
    if (ec) return len * this.instanceSize(ec);
    return len * this.elemStorageWidth(decl.rawType || decl.type);
  },

  /**
   * Memory width of one element of a C array or pointer pointee spelled
   * `type`. Char elements are one byte; 16-bit integers keep their C width
   * (2 bytes) and 32-bit integers their C width (4 bytes), so `uint32_t*`
   * aliasing over a word buffer (`memcpy(W, block, 64)`, SHA words) indexes
   * the exact C layout. Everything else — pointer words, floats, unknown
   * names — is one 8-byte word.
   * @param {string} type @returns {number}
   */
  elemStorageWidth(type) {
    const s0 = this.declarationSpelling(type);
    // Only a real char/bool element array is byte-packed; `char* arr[]` is a
    // word-per-pointer array even though the spelling contains "char".
    if (!hasTopLevelPointerOrRef(s0) && isCharElemType(s0)) return 1;
    // An array decl spelling (`int[3]`, `uint32_t[]`, `new int[]{...}`) is the
    // element type repeated; strip to the element to find its C width. A
    // pointer spelling stays word-sized (word-per-pointer arrays).
    let s = s0;
    const lt = s.indexOf('[');
    if (lt > 0) s = s.slice(0, lt).trim();
    const bits = this.cIntBits(s);
    if (bits === 32) return 4;
    if (bits === 16) return 2;
    if (bits === 8) return 1; // int8_t/uint8_t spell a byte element
    return 8;
  },

  /**
   * Fold an integer expression made only of literals and value-preserving
   * casts/sized-parens.
   *
   * This intentionally does *not* read variables: unlike {@link constExprValue}
   * it is safe to call while lowering runtime expressions, where a mutable
   * global or field that merely has an initialiser must keep its runtime read.
   * Results outside the signed 32-bit range are rejected so that folding can
   * never disagree with the backend's C-width wrapping.
   * @param {any} e @returns {number|null}
   */
  foldIntConst(e) {
    if (!e) return null;
    switch (e.kind) {
      case 'num': {
        if (e.float) return null;
        const v = e.big !== undefined ? Number(e.big) : e.value;
        return Number.isSafeInteger(v) ? v : null;
      }
      case 'cast':
        return this.foldIntConst(e.operand);
      case 'unary': {
        const v = this.foldIntConst(e.operand);
        if (v === null) return null;
        switch (e.op) {
          case '+': return v;
          case '-': return -v;
          case '~': return ~v;
          default: return null;
        }
      }
      case 'binary': {
        const l = this.foldIntConst(e.left);
        const r = this.foldIntConst(e.right);
        if (l === null || r === null) return null;
        let v;
        switch (e.op) {
          case '+': v = l + r; break;
          case '-': v = l - r; break;
          case '*': v = l * r; break;
          // For signed/unsigned-ambiguous operators, fold only when the
          // operands are non-negative, where both interpretations agree.
          case '/': if (r <= 0 || l < 0) return null; v = Math.trunc(l / r); break;
          case '%': if (r <= 0 || l < 0) return null; v = l % r; break;
          case '<<': if (l < 0 || r < 0) return null; v = l << r; break;
          case '>>': if (l < 0 || r < 0) return null; v = l >> r; break;
          case '&': v = l & r; break;
          case '|': v = l | r; break;
          case '^': v = l ^ r; break;
          default: return null;
        }
        // Keep only values that a signed 32-bit C result could hold, so the
        // folded immediate matches what `truncIntResult` would have produced.
        return (v >= -2147483648 && v <= 2147483647) ? v : null;
      }
      default:
        return null;
    }
  },

  /**
   * Structural equality for expression trees. The rotate fold uses this to
   * prove both shift arms read the same source value (macro expansion makes
   * two syntactic copies of it).
   * @param {any} x @param {any} y
   * @returns {boolean}
   */
  sameExpr(x, y) {
    if (!x || !y) return x === y;
    if (x.kind !== y.kind) return false;
    switch (x.kind) {
      case 'num': {
        const xv = this.foldIntConst(x);
        const yv = this.foldIntConst(y);
        return xv !== null && xv === yv;
      }
      case 'var':
        return x.name === y.name;
      case 'member':
        return x.name === y.name && this.sameExpr(x.object, y.object);
      case 'index':
        return this.sameExpr(x.object, y.object) && this.sameExpr(x.index, y.index);
      case 'unary':
        return x.op === y.op && this.sameExpr(x.operand, y.operand);
      case 'cast':
        return x.type === y.type && this.sameExpr(x.operand, y.operand);
      case 'binary':
        return x.op === y.op && this.sameExpr(x.left, y.left) &&
          this.sameExpr(x.right, y.right);
      default:
        return false;
    }
  },

  /**
   * True when evaluating an expression has no side effects, so it may be
   * reordered or collapsed from two occurrences into one. Calls, assignments,
   * increments and anything unrecognised are impure.
   * @param {any} e @returns {boolean}
   */
  isPureExpr(e) {
    if (!e) return true;
    switch (e.kind) {
      case 'num':
      case 'var':
        return true;
      case 'member':
        return this.isPureExpr(e.object);
      case 'index':
        return this.isPureExpr(e.object) && this.isPureExpr(e.index);
      case 'unary':
        return e.op !== '++' && e.op !== '--' && this.isPureExpr(e.operand);
      case 'cast':
        return this.isPureExpr(e.operand);
      case 'binary':
        return this.isPureExpr(e.left) && this.isPureExpr(e.right);
      case 'cond':
        return this.isPureExpr(e.cond) && this.isPureExpr(e.then) &&
          this.isPureExpr(e.else);
      default:
        return false;
    }
  },

  /**
   * Recognise the classic rotate idiom `(v >> a) | (v << (bits - a))`, with
   * either shift order, and return the pieces the backends lower to a single
   * `ror`/`extr`. This is the SHA-2 `ROTR` macro, the hottest expression in
   * the hash loops.
   *
   * The fold requires the two arms to read a structurally identical,
   * side-effect-free value, constant non-zero counts summing to the result
   * width, and an unsigned 32- or 64-bit result (a signed value uses an
   * arithmetic right shift, which is not a rotate).
   * @param {any} e @param {Fn} fn
   * @returns {{value: any, amount: number, bits: number}|null}
   */
  matchRotate(e, fn) {
    if (flag('NO_ROTATE')) return null;
    if (!e || e.kind !== 'binary' || e.op !== '|') return null;
    const l = e.left, r = e.right;
    if (!l || !r || l.kind !== 'binary' || r.kind !== 'binary') return null;
    let shr, shl;
    if (l.op === '>>' && r.op === '<<') { shr = l; shl = r; }
    else if (l.op === '<<' && r.op === '>>') { shl = l; shr = r; }
    else return null;
    if (!this.sameExpr(shr.left, shl.left)) return null;
    if (!this.isPureExpr(shr.left)) return null;
    const down = this.foldIntConst(shr.right);
    const up = this.foldIntConst(shl.right);
    if (down === null || up === null) return null;
    const desc = this.cIntResultType(e, fn);
    if (!desc || !desc.unsigned) return null;
    const bits = desc.bits;
    if (bits !== 32 && bits !== 64) return null;
    if (down <= 0 || up <= 0) return null;
    if (down + up !== bits) return null;
    return { value: shr.left, amount: down, bits };
  },

  /**
   * Recognise a shift by a compile-time constant count so the backends can use
   * the immediate encoding instead of loading the count into the shift register.
   * Only 32- and 64-bit operations have an immediate form; narrower operands
   * promote to `int` (handled by `cIntResultType`) and anything larger or out
   * of range (undefined in C) falls back to the register lowering.
   * @param {any} e @param {Fn} fn
   * @returns {{amount: number, bits: number}|null}
   */
  matchShiftImm(e, fn) {
    if (flag('NO_SHIFT_IMM')) return null;
    if (!e || e.kind !== 'binary' || (e.op !== '<<' && e.op !== '>>')) return null;
    const amount = this.foldIntConst(e.right);
    if (amount === null || !Number.isInteger(amount)) return null;
    const desc = this.cIntResultType(e, fn);
    if (!desc || (desc.bits !== 32 && desc.bits !== 64)) return null;
    if (amount < 0 || amount >= desc.bits) return null;
    return { amount, bits: desc.bits };
  },

  /**
   * True when the 64-bit word holding `e` is known to be zero-extended above
   * bit 31. Only producers whose canonical form is guaranteed qualify: a
   * literal in range, a 32-bit array load (zero-extends), an explicit cast to
   * an unsigned 32-bit type, and a binary op whose 32-bit result was narrowed
   * by `truncIntResult` (or by a previous safe skip).
   * @param {any} e @param {Fn} fn
   */
  zeroExtended32(e, fn) {
    if (!e) return false;
    if (e.kind === 'num') {
      const v = this.foldIntConst(e);
      return v !== null && v >= 0 && v <= 0xffffffff;
    }
    const d = this.cIntResultType(e, fn);
    if (!d || d.bits !== 32 || !d.unsigned) return false;
    return e.kind === 'index' || e.kind === 'binary' || e.kind === 'cast';
  },

  /**
   * A 32-bit unsigned bitwise result computed with 64-bit instructions is
   * already zero-extended when both operands are: `&`, `|`, `^` preserve the
   * cleared upper half, and a logical `>>` of a zero-extended value stays
   * within 32 bits. Skipping the explicit narrowing removes a register move in
   * the hot SHA-2 Ch/Maj and sigma expressions.
   * @param {any} e @param {Fn} fn
   */
  bitwiseTruncRedundant(e, fn) {
    const op = e && e.op;
    if (op !== '&' && op !== '|' && op !== '^' && op !== '>>') return false;
    const d = this.cIntResultType(e, fn);
    if (!d || d.bits !== 32 || !d.unsigned) return false;
    if (!this.zeroExtended32(e.left, fn)) return false;
    if (op === '>>') return this.isUnsignedExpr(e.left, fn);
    return this.zeroExtended32(e.right, fn);
  },

  /**
   * Evaluate a small integer constant expression made only of literals,
   * parentheses and C operators. Returns null when anything else (an
   * identifier, a cast, a template-id, ...) appears.
   * @param {string} text @returns {number|null}
   */
  evalIntExprText(text) {
    const s = String(text);
    let i = 0;
    const skip = () => { while (i < s.length && /\s/.test(s[i])) i++; };
    const num = () => {
      skip();
      const m = /^(0[xX][0-9a-fA-F]+|\d+)(?:[uUlL]+)?/.exec(s.slice(i));
      if (m) {
        i += m[0].length;
        return BigInt(m[1]);
      }
      // Named constants (`internal::kMaxWriteImplPriority`) may appear inside
      // the expression; resolve them through the normal constant evaluator.
      const id = /^[A-Za-z_]\w*(?:\s*::\s*[A-Za-z_]\w*)*/.exec(s.slice(i));
      const v = id ? this.constExprValue(
        id[0].includes('::')
          ? {
              kind: 'member',
              object: { kind: 'var', name: id[0].replace(/\s*::\s*/g, '::').split('::').slice(0, -1).join('::') },
              name: id[0].replace(/\s*::\s*/g, '::').split('::').pop(),
            }
          : { kind: 'var', name: id[0] },
        new Set()) : null;
      if (!id || v === null || v === undefined) throw new Error('not a number');
      i += id[0].length;
      return BigInt(Math.trunc(v));
    };
    const primary = () => {
      skip();
      if (s[i] === '(') {
        i++;
        const v = expr();
        skip();
        if (s[i] !== ')') throw new Error('missing )');
        i++;
        return v;
      }
      if (s[i] === '~') { i++; return ~primary(); }
      if (s[i] === '+') { i++; return primary(); }
      if (s[i] === '-') { i++; return -primary(); }
      return num();
    };
    const mul = () => {
      let v = primary();
      for (;;) {
        skip();
        const op = s[i];
        if (op !== '*' && op !== '/' && op !== '%') return v;
        i++;
        const r = primary();
        if ((op === '/' || op === '%') && r === 0n) throw new Error('div0');
        v = op === '*' ? v * r : op === '/' ? v / r : v % r;
      }
    };
    const add = () => {
      let v = mul();
      for (;;) {
        skip();
        const op = s[i];
        if (op !== '+' && op !== '-') return v;
        i++;
        const r = mul();
        v = op === '+' ? v + r : v - r;
      }
    };
    const shift = () => {
      let v = add();
      for (;;) {
        skip();
        if (s.startsWith('<<', i)) { i += 2; v <<= add(); }
        else if (s.startsWith('>>', i)) { i += 2; v >>= add(); }
        else return v;
      }
    };
    const band = () => {
      let v = shift();
      for (;;) {
        skip();
        if (s[i] !== '&' || s[i + 1] === '&') return v;
        i++; v &= shift();
      }
    };
    const bxor = () => {
      let v = band();
      for (;;) {
        skip();
        if (s[i] !== '^') return v;
        i++; v ^= band();
      }
    };
    const bor = () => {
      let v = bxor();
      for (;;) {
        skip();
        if (s[i] !== '|' || s[i + 1] === '|') return v;
        i++; v |= bxor();
      }
    };
    const expr = () => bor();
    try {
      const v = expr();
      skip();
      if (i !== s.length) return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    } catch {
      return null;
    }
  },
};
