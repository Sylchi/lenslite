/**
 * Type and descriptor semantics shared by both code generators.
 *
 * Mixin for {@link GenBase}; the bodies are the same code that lived in the
 * single class before the split. The importing shell fixes the attach order.
 */

import { debug } from '../../debug.js';
import {
  NO_CLASS,
  Fn,
  substType,
  bindTemplateArgs,
  splitTypeArgs,
  normalizeRet,
  pointeeType,
  isRefType,
  stripRefType,
  isUnsignedCType,
  typeOfName,
  isBytePointerType,
  isCharElemType,
  hasTopLevelPointerOrRef,
  isTypeCastName,
  normalizeCastType,
} from './shared.js';

export const GenBaseTypes = {
  /**
   * Pointee type when a call expression yields a reference, or null.
   *
   * Stream insertion and reference-returning operators are expressions rather
   * than calls, so they are handled explicitly.
   * @param {any} e @param {Fn} fn @returns {string|null}
   */
  refReturnInner(e, fn) {
    if (e && e.kind === 'binary') {
      if (e.op === '<<') {
        const stream = this.streamClassOf(e.left, fn);
        if (stream) return stream;
      }
      const ov = this.resolveOperatorOverload(e.op, e.left, e.right, fn);
      const raw = ov && ov.target && ov.target.retType;
      return raw && isRefType(raw) ? stripRefType(raw) : null;
    }
    const raw = this.callReturnRaw(e, fn);
    if (!raw || !isRefType(raw)) return null;
    return stripRefType(raw);
  },

  /**
   * Expand a file-scope alias template at a concrete use site:
   * `template <class T> using A = B<T>;` turns `A<int>` into `B<int>`.
   * Returns null when the spelling is not an alias-template use.
   * @param {string} type @returns {string|null}
   */
  expandAliasTemplateType(type) {
    const aliases = this.templateAliases;
    if (!aliases || !aliases.size) return null;
    const text = String(type || '').replace(/\s*::\s*/g, '::').trim();
    const lt = text.indexOf('<');
    if (lt < 0 || !text.endsWith('>')) return null;
    const base = text.slice(0, lt).trim();
    if (!base) return null;
    const args = splitTypeArgs(text.slice(lt + 1, -1));
    const alias = aliases.get(base) || aliases.get(base.replace(/^.*::/, ''));
    if (!alias || !alias.target) return null;
    const bound = bindTemplateArgs(alias.params || [], args, alias.packs || []);
    const expanded = substType(alias.target, bound.map, bound.packs);
    return expanded && expanded !== text ? expanded : null;
  },

  typeDescriptor(type) {
    const key = String(type || '');
    const hit = this.typeDescriptorCache?.get(key);
    if (hit !== undefined) return hit;
    const value = this.typeDescriptorUncached(key);
    // A class-template specialization can become resolvable later in the same
    // build, so only stable (non-template) unknown spellings are cached.
    if (value.kind !== 'unknown' || !key.includes('<')) {
      (this.typeDescriptorCache ??= new Map()).set(key, value);
    }
    return value;
  },

  /** @param {string} type */
  typeDescriptorUncached(type) {
    const raw = String(type || '');
    if (!raw.trim()) return { kind: 'unknown', raw };
    const clean = this.expandTypeAliasSpelling(raw)
      .replace(/\b(?:const|volatile|register|mutable|static|extern|inline|constexpr)\b/g, '')
      .trim();
    const isRef = clean.includes('&');
    const isPtr = clean.includes('*') || /\[\s*\]/.test(clean);
    const base = this.canonicalBase(clean);
    if (clean.includes('...')) return { kind: 'any', base, raw, isRef };
    // The mini-STL string is a real class, but string values have a dedicated
    // codegen word class. Keep descriptors uniform whether the type is spelled
    // `string` or `std::string` (classFields only holds the short name).
    if (this.isStringClassType(base)) {
      return { kind: 'string', base, raw, isRef, isPtr };
    }
    if (this.classFields && this.classFields.has(base)) {
      return {
        kind: isPtr || isRef ? 'classptr' : 'class',
        cls: base, base, raw, isRef, isPtr,
      };
    }
    const enumDecl = this.enumDeclForType(base);
    if (enumDecl && !isPtr && !isRef) {
      return {
        kind: 'enum', cls: enumDecl.name, base: enumDecl.name, raw, isRef, isPtr,
        scoped: !!enumDecl.scoped,
      };
    }
    if (/^(?:char|signed char|unsigned char|wchar_t|char16_t|char32_t)$/.test(base) &&
        (isPtr || isRef)) {
      return { kind: 'cstr', base, raw, isRef, isPtr };
    }
    if (/^(?:String|CharSequence|string|std::string)$/.test(base)) {
      return { kind: 'string', base, raw, isRef, isPtr };
    }
    // A pointer to a scalar is an address, not a scalar value. Keeping
    // `unsigned short *` as `ptr` is what lets byte/word element sizing and
    // overload resolution treat pointers uniformly.
    if (isPtr) return { kind: 'ptr', base, raw, isRef, isPtr };
    if (/^(?:float|double|long double)$/.test(base)) {
      return { kind: 'float', base, raw, isRef, isPtr };
    }
    if (/^(?:bool|char|short|int|long|unsigned|signed|size_t|ssize_t|ptrdiff_t|auto)$/.test(base) ||
        /^(?:(?:unsigned|signed)\s+)*(?:char|short|int|long(?:\s+long)?)$/.test(base) ||
        /^(?:u?int\d*_t|u?intptr_t|u?intmax_t|u?int(?:8|16|32|64)_t)$/.test(base) ||
        /^(?:u?int|long|short|char|bool)/.test(base)) {
      return { kind: 'int', base, raw, isRef, isPtr };
    }
    if (isPtr || isRef) return { kind: 'ptr', base, raw, isRef, isPtr };
    return { kind: 'unknown', base, raw, isRef, isPtr };
  },

  /**
   * Class named by a pointer-to-class type, or null. Only single-level
   * pointers (`P*`) point at an inline object; `P**` points at a word.
   * @param {string} type @returns {string|null}
   */
  pointerClassName(type) {
    const s = this.expandTypeAliasSpelling(type);
    const stars = (s.match(/\*/g) || []).length;
    if (stars !== 1) return null;
    return this.resolveClassType(s);
  },

  /**
   * Resolve file-scope type aliases (`using AtomicWord = Atomic64;`) to the
   * canonical base spelling. Overload resolution compares this so an alias and
   * its underlying type are the same type.
   * @param {string} type @returns {string}
   */
  canonicalBase(type) {
    const key = String(type || '');
    const hit = this.canonicalBaseCache?.get(key);
    if (hit !== undefined) return hit;
    const value = this.canonicalBaseUncached(key);
    (this.canonicalBaseCache ??= new Map()).set(key, value);
    return value;
  },

  /** @param {string} type */
  canonicalBaseUncached(type) {
    let base = this.baseTypeName(type).replace(/\s*::\s*/g, '::');
    // Alias templates (`ContextualClass<T>` -> `ContextualVariable<T,T>`)
    // expand to the underlying specialization before ordinary aliases.
    const seenTpl = new Set();
    while (base && !seenTpl.has(base)) {
      seenTpl.add(base);
      const expanded = this.expandAliasTemplateType(base);
      if (!expanded || expanded === base) break;
      base = this.baseTypeName(expanded).replace(/\s*::\s*/g, '::');
    }
    const aliases = this.globalTypeAliases;
    if (!aliases || !aliases.size) return base;
    const seen = new Set();
    while (!seen.has(base)) {
      seen.add(base);
      let next = aliases.get(base);
      if (!next) next = aliases.get(base.replace(/^.*::/, ''));
      if (!next) break;
      next = String(next).trim().replace(/\s*::\s*/g, '::');
      // An alias of a top-level pointer/reference already carries its own
      // suffix; keep the spelling rather than recursively stripping it here.
      // A `*` inside template arguments (`std::vector<constType*>`) is not a
      // top-level indirection and must not stop alias expansion.
      if (/[*&]\s*$/.test(next)) break;
      base = this.baseTypeName(next);
    }
    return base;
  },

  /**
   * Expand file-scope type aliases to a full spelling, including aliases whose
   * target is a pointer or reference (`typedef struct z_stream_s *z_streamp;`).
   * `canonicalBase` deliberately keeps a pointer alias' own spelling, so this
   * helper is the one used where the indirection itself matters.
   * @param {string} type @returns {string}
   */
  expandTypeAliasSpelling(type) {
    const key = String(type || '');
    const hit = this.aliasSpellingCache?.get(key);
    if (hit !== undefined) return hit;
    const value = this.expandTypeAliasSpellingUncached(key);
    (this.aliasSpellingCache ??= new Map()).set(key, value);
    return value;
  },

  /** @param {string} type */
  expandTypeAliasSpellingUncached(type) {
    const raw = String(type || '').trim();
    const aliases = this.globalTypeAliases;
    if (!raw || !aliases || !aliases.size) return raw;
    const base = this.baseTypeName(raw).replace(/\s*::\s*/g, '::');
    if (!base) return raw;
    let next = aliases.get(base) || aliases.get(base.replace(/^.*::/, ''));
    if (!next) return raw;
    let spelling = String(next).trim().replace(/\s*::\s*/g, '::');
    const seen = new Set([base]);
    // Follow alias chains until one introduces its own top-level pointer or
    // reference, which is the final type.
    while (!/[*&]\s*$/.test(spelling)) {
      const b = this.baseTypeName(spelling).replace(/\s*::\s*/g, '::');
      if (!b || seen.has(b)) break;
      seen.add(b);
      const n = aliases.get(b) || aliases.get(b.replace(/^.*::/, ''));
      if (!n) break;
      spelling = String(n).trim().replace(/\s*::\s*/g, '::');
    }
    // Keep the original top-level indirection when the alias names a value
    // type (`const deflate_state *` -> `internal_state *`).
    const stars = (raw.match(/\*/g) || []).length;
    if (stars && !/[*&]\s*$/.test(spelling)) spelling += ` ${'*'.repeat(stars)}`;
    return spelling;
  },

  baseTypeName(type) {
    const text = String(type || '');
    const hit = this.baseNameCache?.get(text);
    if (hit !== undefined) return hit;
    if (debug('DEBUG_BIGTYPE') && text.length > 4000) {
      process.stderr.write(`BIGTYPE len=${text.length} head=${JSON.stringify(text.slice(0, 100))} tail=${JSON.stringify(text.slice(-100))}\n`);
    }
    const value = text
      .replace(/\b(?:const|volatile|static|mutable|register|extern|inline|constexpr)\b/g, '')
      .replace(/[*&\s]+$/, '')
      .trim()
      // Elaborated C spellings (`struct S_s*`, `enum E`) name the same record as
      // the bare tag; classes/enums are registered under their tag name only.
      .replace(/^\s*(?:struct|class|union|enum)\s+(?=[A-Za-z_])/, '');
    (this.baseNameCache ??= new Map()).set(text, value);
    return value;
  },

  /**
   * Resolve a declared type to a registered class name. Namespaces are
   * flattened at parse time, so `std::string` maps to the class `string`;
   * template instantiations keep their full spelling and match exactly.
   * @param {string} type @returns {string|null}
   */
  resolveClassType(type) {
    if (!this.classFields) return null;
    const key = String(type || '');
    const hit = this.resolveClassCache?.get(key);
    if (hit !== undefined) return hit === NO_CLASS ? null : hit;
    const value = this.resolveClassTypeUncached(key);
    // A template-id miss can become a class when the specialization is
    // materialised later; plain spellings are stable, so cache their misses.
    if (value !== null) (this.resolveClassCache ??= new Map()).set(key, value);
    else if (!key.includes('<')) (this.resolveClassCache ??= new Map()).set(key, NO_CLASS);
    return value;
  },

  /** @param {string} type */
  resolveClassTypeUncached(type) {
    let base = this.baseTypeName(type).replace(/\s*::\s*/g, '::');
    // File-scope aliases (`using ExternalPointerTagRange =
    // TagRange<ExternalPointerTag>`) name a class template specialization.
    if (this.globalTypeAliases && this.globalTypeAliases.size) {
      const canon = this.canonicalBase(type);
      if (canon) base = canon;
    }
    if (this.classFields.has(base)) return base;
    const short = base.replace(/^.*::/, '').trim();
    if (short !== base && this.classFields.has(short)) {
      // A qualified type must not collapse onto an unrelated class that only
      // shares the simple name (`absl::Mutex` vs. `v8::base::Mutex`).
      const cls = this.classMap && this.classMap.get(short);
      const q = cls && cls.qualifiedName;
      if (!q || q === base || q.endsWith(`::${base}`) || base.endsWith(`::${q}`)) {
        return short;
      }
      return null;
    }
    // A reference to a class-template specialization that was only reachable
    // from a template body (so the pre-pass could not see a concrete use):
    // materialise it on demand.
    if (base.includes('<') && this.classTemplateDefs) {
      const m = base.match(/^(.*?)\s*<([\s\S]*)>$/);
      if (m) {
        const tbase = m[1].trim();
        const args = splitTypeArgs(m[2]);
        // Non-type template arguments are often named constants
        // (`SmiTagging<kApiTaggedSize>`); fold them to match the concrete
        // explicit specialization (`SmiTagging<4>`).
        const folded = args.map((a) => this.foldTemplateArg(a));
        const spelledName = `${tbase}<${args.join(', ')}>`;
        const foldedName = `${tbase}<${folded.join(', ')}>`;
        // Prefer the folded spelling. Instantiating the literal spelling first
        // would substitute an unevaluated expression into the template body:
        // `priority_tag<1-1>` then derives from `priority_tag<1-1-1>`, and the
        // chain never terminates.
        const names = foldedName !== spelledName
          ? [foldedName, spelledName]
          : [spelledName];
        for (const name of names) {
          if (this.classFields.has(name)) return name;
          if (this.classMap && this.classMap.has(name)) {
            this.ensureClassLayout(name);
            return name;
          }
          const useArgs = name === foldedName ? folded : args;
          const inst = this.instantiateTemplateClass(
            tbase, useArgs, this.classTemplateDefs, name,
            this.partialTemplateDefs || new Map(),
            this.explicitTemplateDefs || new Map());
          if (inst) {
            this.classMap.set(name, inst);
            // Keep the literal spelling usable at call sites that never folded
            // it; both names then share one layout.
            if (name === foldedName && spelledName !== foldedName) {
              this.classMap.set(spelledName, inst);
            }
            this.ensureClassLayout(name);
            return name;
          }
        }
      }
    }
    return null;
  },

  /**
   * Expand file-scope typedefs in a declaration spelling (`Bytef *` ->
   * `unsigned char *`, `z_streamp` -> `z_stream *`). Backends own the alias
   * table; this wrapper keeps shared helpers independent of its storage.
   * @param {string} type @returns {string}
   */
  declarationSpelling(type) {
    const raw = String(type || '').trim();
    if (!raw) return raw;
    return typeof this.expandTypeAliasSpelling === 'function'
      ? this.expandTypeAliasSpelling(raw) : raw;
  },

  /**
   * Codegen word class of a declared type, resolving typedefs first so
   * `Bytef *` is a byte pointer (`string` word class) rather than a plain
   * address. @param {string} type @returns {string}
   */
  declWordClass(type) {
    return typeOfName(this.declarationSpelling(type));
  },

  /**
   * True when a declared type (after typedef expansion) names a packed
   * single-byte element (`char`, `unsigned char`, `Byte`, `uch`, `bool`).
   * @param {string} type @returns {boolean}
   */
  isCharElemDecl(type) {
    const s = this.declarationSpelling(type);
    // `char *arr[N]` stores pointers, not packed bytes: the trailing `*` must
    // survive the classification. `isCharElemType` strips pointer/reference
    // qualifiers, so guard on the top-level spelling first.
    return !hasTopLevelPointerOrRef(s) && isCharElemType(s);
  },

  /**
   * Element type of a top-level pointer spelling (`char*` -> `char`,
   * `P*` -> `int`), or null when `type` is not a pointer. Unlike
   * `pointeeType`, this preserves the packed `char` distinction.
   * @param {string} type @returns {string|null}
   */
  pointerElemType(type) {
    const s = this.declarationSpelling(type);
    let depth = 0;
    let star = -1;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '<') depth++;
      else if (ch === '>') depth = Math.max(0, depth - 1);
      else if (ch === '*' && depth === 0) { star = i; break; }
    }
    if (star < 0) return null;
    const inner = (s.slice(0, star) + s.slice(star + 1)).trim();
    // Classify the pointee as a value, not as an element: `char*` pointees
    // are bytes, while `char**` pointees are still `char*` pointers.
    return this.isCharElemDecl(inner) ? 'char' : typeOfName(inner);
  },

  /**
   * Pointee spelling of a top-level pointer type (`const z_word_t *` ->
   * `const z_word_t`), or null when `type` is not a pointer.
   * @param {string} type @returns {string|null}
   */
  pointerElemRawType(type) {
    const s = this.declarationSpelling(type);
    let depth = 0;
    let star = -1;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '<') depth++;
      else if (ch === '>') depth = Math.max(0, depth - 1);
      else if (ch === '*' && depth === 0) { star = i; break; }
    }
    if (star < 0) return null;
    return (s.slice(0, star) + s.slice(star + 1)).trim() || null;
  },

  /**
   * Element size of a top-level pointer spelling, or null when `type` is not
   * a pointer.
   * @param {string} type @returns {number|null}
   */
  pointerElemSize(type) {
    const s = this.declarationSpelling(type);
    let depth = 0;
    let star = -1;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '<') depth++;
      else if (ch === '>') depth = Math.max(0, depth - 1);
      else if (ch === '*' && depth === 0) { star = i; break; }
    }
    if (star < 0) return null;
    const inner = (s.slice(0, star) + s.slice(star + 1)).trim();
    // A pointer pointee (`char**`) is a word, not a packed byte. Only a
    // non-pointer char/bool pointee is one byte.
    if (!hasTopLevelPointerOrRef(inner) && isCharElemType(inner)) return 1;
    // 16-bit integer pointees keep their C layout (2 bytes). zlib computes
    // buffer offsets in C bytes (`ush*` chains inside a malloc'd byte buffer),
    // so word-sized elements would overrun the allocation.
    const norm = String(inner)
      .replace(/\b(?:const|volatile|register|mutable|static)\b/g, ' ')
      .replace(/\b(?:struct|class|union|enum)\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (/^(?:(?:unsigned|signed)\s+)?short(?:\s+(?:unsigned|signed))?(?:\s+int)?$/.test(norm) ||
        /^(?:u?int16_t|char16_t)$/.test(norm)) {
      return 2;
    }
    // Integer pointees keep their C layout: 4 bytes for `int*`/`uint32_t*`
    // (word-buffer hashing), 1 byte for the `<stdint.h>` 8-bit spellings.
    const bits = this.cIntBits(inner);
    if (bits === 32) return 4;
    if (bits === 8) return 1;
    const cls = this.resolveClassType(inner);
    return cls ? this.instanceSize(cls) : 8;
  },

  /**
   * Size in bytes of one element of a pointer/array. Non-class pointees are
   * word-sized in this runtime; class pointees are whole instances.
   * @param {any} e @param {Fn} fn @returns {number}
   */
  elementSizeOf(e, fn) {
    if (!e) return 8;
    switch (e.kind) {
      case 'var': {
        const v = fn.lookup(e.name);
        if (v && v.rowSize) return v.rowSize;
        // A declared array variable already carries its element stride; a
        // 32-bit element array must step by 4, not a word.
        if (v && v.isArray && v.elemSize != null) return v.elemSize;
        if (v && v.type === 'string') return 1;
        if (v && v.isPointerArray) return 8;
        if (v && v.elemType === 'char') return 1;
        if (v && v.elemClass) return this.instanceSize(v.elemClass);
        const g = this.globals.get(e.name);
        if (g && g.rowSize) return g.rowSize;
        if (g && g.decl && g.decl.isArray && g.elemSize != null) return g.elemSize;
        if (g && g.type === 'string') return 1;
        if (g && g.isPointerArray) return 8;
        if (g && g.elemType === 'char') return 1;
        if (g && g.elemClass) return this.instanceSize(g.elemClass);
        if (v && v.class) return this.instanceSize(v.class);
        if (g && g.cls) return this.instanceSize(g.cls);
        if (fn.owner) {
          const stat = this.staticMemberFor(fn.owner, e.name);
          if (stat) {
            const sg = this.globals.get(stat.key);
            if (sg) {
              if (sg.rowSize) return sg.rowSize;
              if (sg.type === 'string') return 1;
              if (sg.isPointerArray) return 8;
              if (sg.elemType === 'char') return 1;
              if (sg.elemClass) return this.instanceSize(sg.elemClass);
            }
          }
          const info = this.classFieldInfo(fn.owner, e.name);
          if (info && info.isArray) return this.memberArrayShape(info, fn.owner).rowSize;
          // A bare pointer field (`p[i]` inside a method): the step is the
          // pointee size, not a word.
          const raw = this.classFieldRawType(fn.owner, e.name);
          const ps = raw ? this.pointerElemSize(raw) : null;
          if (ps !== null) return ps;
        }
        // A plain pointer local/parameter (`ush *p`): step by the pointee size
        // so pointers into C-laid-out byte buffers stay C-compatible.
        if ((v || g) && !(v && v.isArray) && !(g && g.decl && g.decl.isArray)) {
          const raw = (v && (v.rawType || v.type)) ||
            (g && g.decl && (g.decl.rawType || g.decl.type)) || null;
          const ps = raw ? this.pointerElemSize(raw) : null;
          if (ps !== null) return ps;
        }
        return 8;
      }
      case 'member': {
        const cls = this.objectClass(e.object, fn);
        const info = cls ? this.classFieldInfo(cls, e.name) : null;
        if (info && info.isArray) return this.memberArrayShape(info, cls).rowSize;
        const raw = cls ? this.classFieldRawType(cls, e.name) : null;
        const ps = raw ? this.pointerElemSize(raw) : null;
        if (ps !== null) return ps;
        const ptr = raw ? this.pointerClassName(raw) : null;
        if (ptr) return this.instanceSize(ptr);
        const val = raw ? this.valueClassName(raw) : null;
        if (val) return this.instanceSize(val);
        return 8;
      }
      case 'new':
      case 'newarray': {
        const cls = this.classOfType(e.type);
        return cls ? this.instanceSize(cls) : 8;
      }
      case 'cast': {
        const cls = this.pointerClassName(e.type);
        if (cls) return this.instanceSize(cls);
        // `(char*)p[i]` / `(ush*)p[i]`: index by the cast's pointee size.
        const ps = e.type ? this.pointerElemSize(e.type) : null;
        return ps !== null ? ps : 8;
      }
      case 'str':
        // String literal: `"abc"[0]` is a single byte.
        return 1;
      case 'call': {
        // `v.begin()` yields `T*`: step and load by the pointee's C width.
        const raw0 = this.callReturnRaw(e, fn);
        const raw = raw0 && isRefType(raw0) ? stripRefType(raw0) : raw0;
        if (raw) {
          const ps = this.pointerElemSize(raw);
          if (ps !== null) return ps;
        }
        return 8;
      }
      case 'postinc':
      case 'preinc':
        // `*p++` / `*(++p)`: step and load by the pointer's pointee size.
        return this.elementSizeOf(e.operand, fn);
      case 'index': {
        // `a[i][j]`: the stride of the second subscript is the innermost
        // element size, not the row stride reported for the array itself.
        // A pointer element (`char *b[N]`) steps by its pointee instead:
        // `b[i]` is an address, so `b[i][j]` walks bytes (or ints), not the
        // 8-byte pointer slots of `b`.
        if (this.indexResultIsPointer(e, fn)) {
          const raw = this.exprRawType(e, fn);
          const ps = raw ? this.pointerElemSize(raw) : null;
          if (ps !== null) return ps;
          return 8;
        }
        const o = e.object;
        if (o && o.kind === 'index') return this.elementSizeOf(o, fn);
        if (o && o.kind === 'var') {
          const v = fn.lookup(o.name);
          if (v && v.elemSize != null) return v.elemSize;
          const g = this.globals.get(o.name);
          if (g && g.elemSize != null) return g.elemSize;
        }
        if (o && o.kind === 'member') {
          const cls = this.objectClass(o.object, fn);
          const info = cls ? this.classFieldInfo(cls, o.name) : null;
          if (info && info.isArray) {
            const shape = this.memberArrayShape(info, cls);
            if (shape) return shape.elemSize;
          }
        }
        // Pointer arithmetic: the pointee size (`ush*` buffers are 2-byte).
        return o ? this.elementSizeOf(o, fn) : 8;
      }
      case 'unary':
        if (e.op === '&') {
          const cls = this.objectClass(e.operand, fn);
          return cls ? this.instanceSize(cls) : 8;
        }
        // `*(++p)` / `*(--p)`: the dereferenced element size is that of the
        // pointer inside, not a word.
        if (e.op === '++' || e.op === '--') return this.elementSizeOf(e.operand, fn);
        // `(*table)[i]`: the deref result is a pointer/array expression whose
        // element size is the pointee of that result ("code **table" -> code).
        if (e.op === '*') {
          const raw = this.exprRawType(e, fn);
          if (raw) {
            const ps = this.pointerElemSize(raw);
            if (ps !== null) return ps;
          }
        }
        return 8;
      case 'binary': {
        const lt = this.exprType(e.left, fn);
        const rt = this.exprType(e.right, fn);
        if (lt === 'ptr') return this.elementSizeOf(e.left, fn);
        if (rt === 'ptr') return this.elementSizeOf(e.right, fn);
        return 8;
      }
      default:
        return 8;
    }
  },

  /**
   * Static shape of an expression used as the base of a subscript.
   *
   * An array reports how many dimensions remain and whether a one-dimensional
   * element is itself a pointer (`P* arr[N]`). A pointer reports whether its
   * pointee is another pointer (`T**`). Rows of a true multidimensional array
   * are plain arrays, not pointers, so `a[i][j]` indexes the row inline.
   *
   * Used to decide whether a nested subscript must load a pointer value
   * (`char *b[N]; b[i][j]`) or take the address of an inline row
   * (`int a[N][M]; a[i][j]`).
   * @param {any} e @param {Fn} fn
   * @returns {{array:true,dims:number,pointerElem:boolean}|
   *           {pointer:true,pointeeIsPointer:boolean}|null}
   */
  containerShape(e, fn) {
    if (!e) return null;
    switch (e.kind) {
      case 'index': {
        const inner = this.containerShape(e.object, fn);
        if (!inner) return null;
        if (inner.array) {
          if (inner.dims > 1) {
            return { array: true, dims: inner.dims - 1, pointerElem: inner.pointerElem };
          }
          // One dimension left: the element is a scalar. A pointer element
          // is an indexable container of one pointer level.
          return inner.pointerElem ? { pointer: true, pointeeIsPointer: false } : null;
        }
        // Indexing a pointer drops one level.
        return inner.pointeeIsPointer ? { pointer: true, pointeeIsPointer: false } : null;
      }
      case 'unary':
        if (e.op !== '*') return null;
        {
          const inner = this.containerShape(e.operand, fn);
          if (inner && inner.pointer && inner.pointeeIsPointer) {
            return { pointer: true, pointeeIsPointer: false };
          }
        }
        return null;
      case 'var': {
        const v = fn.lookup(e.name);
        if (v) {
          if (v.isArray) {
            return { array: true, dims: v.dimCount || 1, pointerElem: !!v.isPointerArray };
          }
          return this.pointerContainerShape(v.rawType || v.type);
        }
        const g = this.globals.get(e.name);
        if (g) {
          if (g.decl && g.decl.isArray) {
            return { array: true, dims: g.dimCount || 1, pointerElem: !!g.isPointerArray };
          }
          return this.pointerContainerShape(
            (g.decl && (g.decl.rawType || g.decl.type)) || g.type);
        }
        if (fn.owner) {
          const stat = this.staticMemberFor(fn.owner, e.name);
          if (stat) {
            const sg = this.globals.get(stat.key);
            if (sg) {
              if (sg.decl && sg.decl.isArray) {
                return { array: true, dims: sg.dimCount || 1, pointerElem: !!sg.isPointerArray };
              }
              return this.pointerContainerShape(
                (sg.decl && (sg.decl.rawType || sg.decl.type)) || sg.type);
            }
          }
          const info = this.classFieldInfo(fn.owner, e.name);
          if (info) return this.memberContainerShape(info, fn.owner);
        }
        return null;
      }
      case 'member': {
        const sm = this.qualifiedStaticMember(e, fn);
        if (sm) {
          const g = this.globals.get(sm.key);
          if (g) {
            if (g.decl && g.decl.isArray) {
              return { array: true, dims: g.dimCount || 1, pointerElem: !!g.isPointerArray };
            }
            return this.pointerContainerShape(
              (g.decl && (g.decl.rawType || g.decl.type)) || g.type);
          }
        }
        const cls = this.objectClass(e.object, fn);
        const info = cls ? this.classFieldInfo(cls, e.name) : null;
        return info ? this.memberContainerShape(info, cls) : null;
      }
      case 'cast':
      case 'call':
        return this.pointerContainerShape(this.exprRawType(e, fn));
      default:
        return null;
    }
  },

  /**
   * Container shape of a declared spelling. Pointers of depth one yield
   * scalars when indexed; deeper pointers yield another pointer.
   * @param {string|null|undefined} raw
   * @returns {{pointer:true,pointeeIsPointer:boolean}|null}
   */
  pointerContainerShape(raw) {
    if (!raw) return null;
    const s = this.declarationSpelling(raw);
    if (!s || /\[/.test(s)) return null;
    let depth = 0;
    let angle = 0;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '<') angle++;
      else if (ch === '>') angle = Math.max(0, angle - 1);
      else if ((ch === '*' || ch === '&') && angle === 0) depth++;
    }
    if (!depth) return null;
    return { pointer: true, pointeeIsPointer: depth >= 2 };
  },

  /**
   * Container shape of a class field.
   * @param {any} info class field declaration
   * @param {string|null} owner
   * @returns {{array:true,dims:number,pointerElem:boolean}|
   *           {pointer:true,pointeeIsPointer:boolean}|null}
   */
  memberContainerShape(info, owner) {
    if (!info) return null;
    if (!info.isArray) return this.pointerContainerShape(this.classFieldRawType(owner, info.name));
    const shape = this.memberArrayShape(info, owner);
    return {
      array: true,
      dims: Math.max(1, shape.dims.length),
      pointerElem: !!shape.isPointerArray,
    };
  },

  /**
   * True when evaluating `indexExpr` (an `index` node) yields a pointer value
   * stored in memory rather than an inline array row.
   *
   * `char *b[N]` holds N addresses, so `b[i]` is one of them and
   * `b[i][j]` must use the loaded value as its base. A true multidimensional
   * array (`int a[N][M]`) stores row `i` inline, so `a[i][j]` needs that row's
   * address instead.
   * @param {any} indexExpr @param {Fn} fn @returns {boolean}
   */
  indexResultIsPointer(indexExpr, fn) {
    if (!indexExpr || indexExpr.kind !== 'index') return false;
    const shape = this.containerShape(indexExpr.object, fn);
    if (!shape) return false;
    return shape.array
      ? shape.dims === 1 && shape.pointerElem
      : shape.pointeeIsPointer;
  },

  /**
   * True when the field's declared type is a function pointer — a
   * function-pointer typedef alias (`typedef int (*cb)(...)`) or an inline
   * `int (*)(...)` spelling. Returns the raw spelling, or null.
   * @param {string} cls @param {string} name
   */
  fnPtrFieldType(cls, name) {
    if (!cls) return null;
    return this.fnPtrType(this.classFieldRawType(cls, name));
  },

  /**
   * True when `e` denotes a function pointer value (a local/global variable or
   * a class field declared with a function-pointer type). Dereferencing such a
   * value is the identity: `(*fp)(args)` must call the address in `fp`, not
   * load a word from it.
   * @param {any} e @param {Fn} fn @returns {boolean}
   */
  isFnPtrExpr(e, fn) {
    if (!e) return false;
    if (e.kind === 'unary' && e.op === '*') return this.isFnPtrExpr(e.operand, fn);
    if (e.kind === 'var') {
      const v = fn.lookup(e.name);
      if (v && v.isFnPtr) return true;
      const g = this.globals.get(e.name);
      if (g && (g.isFnPtr || this.fnPtrType((g.decl && g.decl.rawType) || g.decl?.type))) {
        return true;
      }
      if (fn.owner && this.fnPtrFieldType(fn.owner, e.name)) return true;
      return false;
    }
    if (e.kind === 'member') {
      const cls = this.objectClass(e.object, fn);
      return !!(cls && this.fnPtrFieldType(cls, e.name));
    }
    return false;
  },

  /**
   * True when a declared type spelling is a function pointer: an inline
   * `Ret (*)(...)` spelling or a function-pointer typedef alias
   * (`in_func`, `alloc_func`). Returns the raw spelling, or null.
   * @param {string|null|undefined} type @returns {string|null}
   */
  fnPtrType(type) {
    if (!(this.fnPtrTypes && this.fnPtrTypes.size)) return null;
    const raw = String(type || '').trim();
    if (!raw) return null;
    if (/\(\s*\*(?:\s*\w+\s*)?\)\s*\(/.test(raw)) return raw;
    const alias = raw
      .replace(/^(?:const|volatile)\s+/, '')
      .replace(/[*&\s]+$/, '')
      .trim();
    if (this.fnPtrTypes.has(alias) || this.fnPtrTypes.has(alias.replace(/^.*::/, ''))) {
      return raw;
    }
    return null;
  },

  /**
   * Class named by the element of a pointer type, stripping one pointer level
   * first: `T**` -> class of `T*` -> `T`. Used for `(*table)[i]` where the
   * container is reached through a pointer-to-pointer.
   * @param {string} type @returns {string|null}
   */
  pointeeClassName(type) {
    let s = this.expandTypeAliasSpelling(String(type || ''));
    s = s.replace(/\b(?:const|volatile)\b/g, '').replace(/\s+/g, ' ').trim();
    const star = s.lastIndexOf('*');
    if (star < 0) return null;
    const inner = (s.slice(0, star) + s.slice(star + 1)).trim();
    return this.pointerClassName(inner) || this.resolveClassType(inner);
  },

  valueClassName(type) {
    const s = String(type || '');
    if (s.includes('*') || s.includes('&')) return null;
    return this.resolveClassType(type);
  },

  /** @param {string} type @returns {string|null} */

  classOfType(type) {
    return this.valueClassName(type);
  },

  /**
   * True for the mini-STL string class (`std::string`, stored as the
   * unqualified class name `string`). Overload ranking uses this to prefer a
   * `const char*` parameter over a converting `std::string` one for a literal.
   * @param {string} cls
   */
  isStringClassType(cls) {
    const s = String(cls || '').replace(/\s*::\s*/g, '::');
    return /^(?:std::)?string$/.test(s) || /^std::basic_string</.test(s);
  },

  /**
   * Class named by a value, pointer or reference type (`P`, `P*`, `P&`), or
   * null. Used where the spelling of the indirection does not matter, such as
   * the return type of an overloaded operator.
   * @param {string} type @returns {string|null}
   */
  classTypeName(type) {
    return this.resolveClassType(type);
  },

  /**
   * Step applied by `++`/`--` to a variable slot or global.
   * @param {{type?:string, elemClass?:string|null}} v @returns {number}
   */
  incrementStep(v) {
    if (v && v.elemClass) return this.instanceSize(v.elemClass);
    if (v && (v.type === 'ptr' || v.isRef)) {
      if (v.isRef && v.refValueType && v.refValueType !== 'ptr') return 1;
      // Step by the C pointee size (`Bytef*` is one byte, `ush*` two), so
      // pointer walks through raw byte buffers stay C-compatible.
      const raw = v.rawType || (v.decl && (v.decl.rawType || v.decl.type)) || null;
      if (raw) {
        const ps = this.pointerElemSize(raw);
        if (ps !== null) return ps;
      }
      return 8;
    }
    return 1;
  },

  /**
   * True for `std::ostream` and friends. The C++ standard library is not part
   * of the input graph, so these types have no parsed definition; streams are
   * lowered to the owned print routines.
   * @param {string} type
   */
  isStreamType(type) {
    const s = String(type || '');
    return /\b(?:basic_)?[ow]?stream\b/.test(s) &&
      /(?:^|::)(?:std::)?(?:basic_)?[ow]?stream\b/.test(s);
  },

  /**
   * The opaque stream class of an `os << ...` chain, or null.
   * @param {any} e @param {Fn} fn @returns {string|null}
   */
  streamClassOf(e, fn) {
    if (!e) return null;
    if (e.kind === 'binary' && e.op === '<<') return this.streamClassOf(e.left, fn);
    if (e.kind === 'call') {
      const raw = this.callReturnRaw(e, fn);
      if (raw && this.isStreamType(raw)) return 'std::ostream';
    }
    if ((e.kind === 'var' || e.kind === 'member') &&
        /^(?:std::)?(?:w?cout|w?cerr|w?clog|w?cin)$/.test(
          e.kind === 'member' ? `std::${e.name}` : e.name)) {
      return 'std::ostream';
    }
    const cls = this.objectClass(e, fn);
    if (cls && this.isStreamType(cls)) return cls;
    if (e.kind === 'var') {
      const v = fn.lookup(e.name);
      const g = this.globals.get(e.name);
      const raw = (v && (v.rawType || v.refValueType)) ||
        (g && g.decl && g.decl.type);
      if (raw && this.isStreamType(raw)) return 'std::ostream';
    }
    return null;
  },

  /**
   * True for the mini-STL vector (any element type). Brace initialisation of
   * a vector lowers to `push_back` calls because the header has no
   * `initializer_list` constructor.
   * @param {string} cls
   */
  isVectorClass(cls) {
    if (!cls || !this.classMap || !this.classMap.has(cls)) return false;
    const base = String(cls).replace(/\s*::\s*/g, '::').replace(/<.*$/, '');
    return /(?:^|::)vector$/.test(base) &&
      this.findMethodCandidates(cls, 'push_back').length > 0;
  },

  /**
   * Type of the value obtained by dereferencing/indexing a pointer-like
   * expression. Unknown pointee types default to a word-sized integer.
   * @param {any} e @param {Fn} fn
   * @returns {string}
   */
  elementTypeOf(e, fn) {
    if (!e) return 'int';
    if (e.kind === 'var') {
      const v = fn.lookup(e.name);
      if (v && v.type === 'string') return 'char';
      if (v && v.elemType) return v.elemType;
      const g = this.globals.get(e.name);
      if (g && g.type === 'string') return 'char';
      if (g && g.elemType) return g.elemType;
      if (fn.owner) {
        const info = this.classFieldInfo(fn.owner, e.name);
        if (info && info.isArray) {
          return this.isCharElemDecl(info.type) ? 'char'
            : (this.classOfType(info.type) ? 'int' : typeOfName(info.type));
        }
        const raw = this.classFieldRawType(fn.owner, e.name);
        const pt = raw ? this.pointerElemType(raw) : null;
        if (pt !== null) return pt;
      }
      return 'int';
    }
    if (e.kind === 'member') {
      const cls = this.objectClass(e.object, fn);
      if (cls) {
        const info = this.classFieldInfo(cls, e.name);
        if (info && info.isArray) {
          return this.isCharElemDecl(info.type) ? 'char'
            : (this.classOfType(info.type) ? 'int' : typeOfName(info.type));
        }
        const raw = this.classFieldRawType(cls, e.name);
        const pt = raw ? this.pointerElemType(raw) : null;
        if (pt !== null) return pt;
        if (raw && /\[\]$/.test(String(raw).trim())) return typeOfName(raw);
      }
      return 'int';
    }
    if (e.kind === 'cast') return pointeeType(e.type);
    if (e.kind === 'newarray') return typeOfName(e.type);
    // `*p++` dereferences the old value of `p`, so the element type comes
    // from the incremented pointer, not a word-sized default.
    if ((e.kind === 'postinc' || e.kind === 'preinc') && e.operand) {
      return this.elementTypeOf(e.operand, fn);
    }
    // `a[i][j]`: indexing a row preserves the array's element type, so a
    // multidimensional `char` array loads bytes at the innermost subscript.
    // A pointer element consumes one pointer level instead: `char *b[N]`
    // makes `b[i]` a char pointer, so `b[i][j]` is a byte, not a pointer.
    if (e.kind === 'index') {
      if (this.indexResultIsPointer(e, fn)) {
        const raw = this.exprRawType(e, fn);
        const pt = raw ? this.pointerElemType(raw) : null;
        return pt !== null ? pt : 'int';
      }
      return this.elementTypeOf(e.object, fn);
    }
    if (e.kind === 'unary' && e.op === '&') return this.exprType(e.operand, fn);
    if (e.kind === 'binary' && (e.op === '+' || e.op === '-')) {
      if (this.exprType(e.left, fn) === 'ptr') return this.elementTypeOf(e.left, fn);
      if (this.exprType(e.right, fn) === 'ptr') return this.elementTypeOf(e.right, fn);
    }
    return 'int';
  },

  exprDescriptor(e, fn) {
    if (!e || !fn || typeof e !== 'object') return this.exprDescriptorUncached(e, fn);
    let cache = this.exprDescCache.get(fn);
    if (!cache) { cache = new WeakMap(); this.exprDescCache.set(fn, cache); }
    if (cache.has(e)) return cache.get(e);
    const d = this.normalizeDescriptor(this.exprDescriptorUncached(e, fn));
    cache.set(e, d);
    return d;
  },

  exprDescriptorUncached(e, fn) {
    if (!e) return { kind: 'unknown' };
    switch (e.kind) {
      case 'num':
        return e.float ? { kind: 'float', base: 'float' }
          : { kind: 'int', base: 'int', zero: Number(e.value) === 0 };
      case 'str':
        return { kind: 'string', base: 'char*' };
      case 'var': {
        if (e.name === 'nullptr' || e.name === 'NULL') return { kind: 'ptr', null: true };
        const v = fn.lookup(e.name);
        if (v) {
          // A local array used as a value decays to a pointer to its first
          // element (`crc32(check, hbuf, 2)`), not a scalar.
          if (v.isArray) {
            const elem = v.elemType || 'int';
            if (elem === 'char') {
              return { kind: 'cstr', base: 'char', raw: 'char*', isPtr: true };
            }
            return {
              kind: 'ptr', base: elem, raw: `${elem}*`, isPtr: true,
              cls: v.elemClass || null,
            };
          }
          // Normalised C-string locals/parameters carry type 'string'.
          if (v.type === 'string' && !v.class) {
            // A byte pointer (`unsigned char*`) shares the word class but is
            // not a C string for overload resolution.
            if (isBytePointerType(v.rawType)) {
              return { kind: 'cstr', base: 'unsigned char', raw: v.rawType, isPtr: true };
            }
            return { kind: 'string', base: 'char*' };
          }
          if (v.isRef) {
            if (v.class) return { kind: 'class', cls: v.class, ref: true };
            return this.typeDescriptor(v.refValueType || v.type || 'int');
          }
          if (v.class) {
            // A class pointer (`External*`) also records its pointee class for
            // member access, but its descriptor stays a pointer: `p == nullptr`
            // must not resolve a class-style operator overload.
            if (v.rawType) {
              const raw = this.typeDescriptor(v.rawType);
              if (raw.isPtr) return raw;
            }
            return { kind: 'class', cls: v.class };
          }
          const d = this.typeDescriptor(v.rawType || v.type || 'int');
          if (!v.rawType) {
            if (v.elemClass) d.cls = v.elemClass;
            if (v.elemType) d.base = v.elemType;
          } else if (!d.cls && v.elemClass) {
            d.cls = v.elemClass;
          }
          return d;
        }
        const g = this.globals.get(e.name);
        if (g) {
          if (g.type === 'string' && !g.cls) return { kind: 'string', base: 'char*' };
          // A global array decays to a pointer to its first element. The
          // storage holds that address, so the descriptor is the pointer type
          // (`char[]` is a C string/`const char*`, other arrays are `T*`). This
          // is what lets generated table-driven code bind `llparse_blob2` to
          // an `unsigned char*` parameter.
          if (g.decl && g.decl.isArray) {
            const elem = g.elemType || 'int';
            if (elem === 'char') {
              return { kind: 'cstr', base: 'char', raw: 'char*', isPtr: true };
            }
            return {
              kind: 'ptr', base: elem, raw: `${elem}*`, isPtr: true,
              cls: g.elemClass || null,
            };
          }
          if (g.cls) return { kind: 'class', cls: g.cls };
          const d = this.typeDescriptor((g.decl && g.decl.type) || g.type);
          if (g.elemClass) d.cls = g.elemClass;
          if (g.elemType) d.base = g.elemType;
          return d;
        }
        if (fn.owner) {
          const raw = this.classFieldRawType(fn.owner, e.name);
          if (raw) {
            const d = this.typeDescriptor(raw);
            if (d.kind === 'class' || d.kind === 'classptr') {
              d.cls = d.cls || this.pointerClassName(raw) || this.valueClassName(raw);
            }
            return d;
          }
        }
        // An unscoped enumerator used by bare name keeps its enum type, which
        // decides overloads such as `Contains(Tag)` vs `Contains(TagRange)`.
        const bareEnum = this.enumBareTypes && this.enumBareTypes.get(e.name);
        if (bareEnum) {
          return {
            kind: 'enum', cls: bareEnum.name, base: bareEnum.name,
            scoped: !!bareEnum.scoped,
          };
        }
        return { kind: 'unknown', base: 'int' };
      }
      case 'unary': {
        if (e.op === '&') {
          const cls = this.objectClass(e.operand, fn);
          if (cls) return { kind: 'ptr', cls, base: cls, isPtr: true };
          // The pointee type decides pointer overloads. `&buf[0]` where `buf`
          // is a `char[]` is a `char*`, not `void*`; without this every call
          // passing an array element's address failed to bind.
          const inner = this.exprDescriptor(e.operand, fn);
          let base = inner.kind === 'class' ? inner.cls : inner.base;
          if (!base) {
            base = inner.kind === 'string' || inner.kind === 'cstr' ? 'char' : 'void';
          }
          return {
            kind: 'ptr', cls: inner.kind === 'class' ? inner.cls || null : null,
            base, raw: `${base}*`, isPtr: true,
          };
        }
        if (e.op === '*') {
          const cls = this.objectClass(e, fn);
          if (cls) return { kind: 'class', cls };
          return this.typeDescriptor(this.exprType(e, fn));
        }
        return this.exprDescriptor(e.operand, fn);
      }
      case 'index': {
        const cls = this.pointerClassOf(e.object, fn);
        if (cls) return { kind: 'class', cls };
        return this.typeDescriptor(this.exprType(e, fn));
      }
      case 'member': {
        const qualified = this.qualifiedExprName(e);
        const enumDecl = qualified && this.enumMemberTypes
          ? this.enumMemberTypes.get(qualified.replace(/\s*::\s*/g, '::'))
          : null;
        if (enumDecl) {
          return {
            kind: 'enum', cls: enumDecl.name, base: enumDecl.name,
            scoped: !!enumDecl.scoped,
          };
        }
        const cls = this.objectClass(e.object, fn);
        if (cls) {
          // An array field used as a value decays to a pointer to its first
          // element (`state->lens` passed to `inflate_table`), so overload
          // resolution sees an address rather than a scalar.
          const info = this.classFieldInfo(cls, e.name);
          if (info && info.isArray) {
            const shape = this.memberArrayShape(info, cls);
            const elemSpelling = this.expandTypeAliasSpelling(info.rawType || info.type);
            if (!shape.elemClass && shape.elemSize === 1) {
              return { kind: 'cstr', base: 'char', raw: 'char*', isPtr: true };
            }
            return {
              kind: 'ptr',
              base: this.baseTypeName(elemSpelling),
              raw: `${elemSpelling} *`,
              isPtr: true,
              cls: shape.elemClass || null,
            };
          }
          const raw = this.classFieldRawType(cls, e.name);
          if (raw) {
            const d = this.typeDescriptor(raw);
            if (d.kind === 'class' || d.kind === 'classptr') {
              d.cls = d.cls || this.pointerClassName(raw) || this.valueClassName(raw);
            }
            return d;
          }
        }
        return this.typeDescriptor(this.exprType(e, fn));
      }
      case 'cond': {
        // A ternary keeps the more specific branch type: a pointer chosen
        // against a null constant is still a pointer for overload resolution.
        const a = this.exprDescriptor(e.then, fn);
        const b = this.exprDescriptor(e.else, fn);
        if (a.kind === 'unknown') return b;
        if (b.kind === 'unknown') return a;
        const ptrish = (d) => d.kind === 'ptr' || d.kind === 'cstr' ||
          d.kind === 'classptr';
        if (ptrish(a) && b.zero) return a;
        if (ptrish(b) && a.zero) return b;
        if (ptrish(a) && ptrish(b)) return a.kind === 'ptr' ? a : b;
        return a;
      }
      case 'new':
        if (e.brace && !e.isNew && !this.classFields.has(e.type)) {
          return this.typeDescriptor(e.type);
        }
        return { kind: 'ptr', cls: e.type, base: e.type };
      case 'newarray':
        return { kind: 'ptr', cls: this.classOfType(e.type), base: e.type };
      case 'cast':
        return this.typeDescriptor(e.type);
      case 'call': {
        if (this.isMoveForwardCall(e)) {
          return this.exprDescriptor(e.args[0], fn);
        }
        const raw0 = this.callReturnRaw(e, fn);
        const raw = raw0 && isRefType(raw0) ? stripRefType(raw0) : raw0;
        if (raw) {
          const cls = this.pointerClassName(raw) || this.valueClassName(raw);
          if (cls) {
            return {
              kind: this.pointerClassName(raw) ? 'ptr' : 'class',
              cls, base: cls,
            };
          }
          return this.typeDescriptor(raw);
        }
        return this.typeDescriptor(this.exprType(e, fn));
      }
      case 'binary': {
        const overload = this.resolveOperatorOverload(e.op, e.left, e.right, fn);
        if (overload) {
          const raw = overload.target.retType || 'int';
          const cls = this.classTypeName(raw);
          if (cls) {
            return {
              kind: this.pointerClassName(raw) ? 'classptr' : 'class',
              cls, base: cls, raw,
            };
          }
          return this.typeDescriptor(raw);
        }
        // Pointer arithmetic keeps the pointer operand's type even when the
        // word class is `string` (a byte pointer such as `state->window`).
        if (e.op === '+' || e.op === '-') {
          const l = this.exprDescriptor(e.left, fn);
          const r = this.exprDescriptor(e.right, fn);
          const ptrish = (d) => d.kind === 'ptr' || d.kind === 'cstr' ||
            d.kind === 'classptr';
          if (ptrish(l) && !ptrish(r)) return l;
          if (ptrish(r) && !ptrish(l)) return r;
        }
        return this.typeDescriptor(this.exprType(e, fn));
      }
      // Increment/decrement and compound assignment keep the operand's type
      // (a pointer stays a pointer), which overload resolution relies on.
      case 'postinc':
      case 'preinc':
        return this.exprDescriptor(e.operand, fn);
      case 'assign':
        return this.exprDescriptor(e.target, fn);
      default: {
        const t = this.exprType(e, fn);
        if (t === 'string') return { kind: 'string', base: 'char*' };
        if (t === 'float') return { kind: 'float', base: 'float' };
        if (t === 'ptr') return { kind: 'ptr', base: 'void*' };
        return { kind: 'int', base: 'int' };
      }
    }
  },

  exprTypeUncached(e, fn) {
    if (!e) return 'int';
    switch (e.kind) {
      case 'str': return 'string';
      case 'num': return e.float ? 'float' : 'int';
      case 'index': return this.elementTypeOf(e.object, fn);
      case 'cast': return normalizeCastType(e.type);
      case 'lambda': return 'ptr';
      case 'arrayinit':
      case 'newarray':
        return 'ptr';
      case 'new':
        // Scalar brace construction (`uint64_t{1}`) is a value, not a
        // pointer; class brace construction still yields an object pointer.
        if (e.brace && !e.isNew && !this.classFields.has(e.type)) return 'int';
        return 'ptr';
      case 'delete':
        return 'int';
      case 'unary':
        if (e.op === '&') return 'ptr';
        if (e.op === '*') return this.elementTypeOf(e.operand, fn);
        return this.exprType(e.operand, fn);
      case 'var': {
        const v = fn.lookup(e.name);
        if (v) {
          if (v.isRef) return v.class ? 'int' : (v.refValueType || 'int');
          return v.type;
        }
        const g = this.globals.get(e.name);
        if (g) return g.decl && g.decl.isArray ? 'ptr' : g.type;
        if (fn.owner) {
          const off = this.classFieldOffset(fn.owner, e.name);
          if (off >= 0) return this.classFieldType(fn.owner, e.name);
          const stat = this.staticMemberFor(fn.owner, e.name);
          if (stat) return typeOfName(stat.type);
        }
        return 'int';
      }
      case 'member': {
        const sm = this.qualifiedStaticMember(e, fn);
        if (sm) return typeOfName(sm.type);
        const cls = this.objectClass(e.object, fn);
        if (cls && this.classFieldOffset(cls, e.name) >= 0) {
          return this.classFieldType(cls, e.name);
        }
        if (cls) {
          const stat = this.staticMemberFor(cls, e.name);
          if (stat) return typeOfName(stat.type);
        }
        if (this.isNamespaceQualifier(e.object, fn)) {
          const g = this.globals.get(e.name);
          if (g) return g.decl && g.decl.isArray ? 'ptr' : g.type;
          if (this.enumValues.has(e.name)) return 'int';
        }
        return 'int';
      }
      case 'binary': {
        const overload = this.resolveOperatorOverload(e.op, e.left, e.right, fn);
        if (overload) return this.retOf(overload.target);
        const lt = this.exprType(e.left, fn);
        const rt = this.exprType(e.right, fn);
        if (e.op === '+' && (lt === 'string' || rt === 'string')) return 'string';
        if (lt === 'ptr' || rt === 'ptr') {
          if (e.op === '-' && lt === 'ptr' && rt === 'ptr') return 'int';
          if (e.op === '+' || e.op === '-') return 'ptr';
        }
        const cmp = e.op === '==' || e.op === '!=' || e.op === '<' || e.op === '<=' ||
          e.op === '>' || e.op === '>=' || e.op === '===' || e.op === '!==';
        if ((lt === 'float' || rt === 'float') && !cmp) return 'float';
        return 'int';
      }
      case 'call': {
        const inner = this.refReturnInner(e, fn);
        if (inner) {
          if (this.valueClassName(inner)) return 'int';
          return typeOfName(inner);
        }
        const clo = this.closureInfo(e.callee, fn);
        if (clo) {
          const rt = normalizeRet(clo.ret);
          return rt === 'void' ? 'int' : rt;
        }
        const f = this.resolveCallTarget(e.callee, e.args || [], fn, 'function');
        return f ? this.retOf(f) : 'int';
      }
      case 'cond': {
        const t = this.exprType(e.then, fn);
        const f = this.exprType(e.else, fn);
        if (t === 'string' || f === 'string') return 'string';
        return t === 'float' || f === 'float' ? 'float' : 'int';
      }
      case 'notnull':
        return this.exprType(e.operand, fn);
      case 'sequence': {
        const items = e.items || [];
        return items.length ? this.exprType(items[items.length - 1], fn) : 'int';
      }
      default:
        return 'int';
    }
  },

  /**
   * Static type of an expression, without emitting anything.
   * @param {any} e @param {Fn} fn
   * @returns {'int'|'string'}
   */
  exprType(e, fn) {
    if (!e || !fn || typeof e !== 'object') return this.exprTypeUncached(e, fn);
    let cache = this.exprTypeCache.get(fn);
    if (!cache) { cache = new WeakMap(); this.exprTypeCache.set(fn, cache); }
    if (cache.has(e)) return cache.get(e);
    const t = this.exprTypeUncached(e, fn);
    cache.set(e, t);
    return t;
  },

  /**
   * Declared element spelling of an array/pointer container expression, or
   * null when it cannot be determined. Used to keep the C width of element
   * loads (e.g. `z_word_t`, `ush`) when an expression is narrowed.
   * @param {any} e @param {Fn} fn @returns {string|null}
   */
  exprElemRawType(e, fn) {
    if (!e) return null;
    if (e.kind === 'index') return this.exprElemRawType(e.object, fn);
    if (e.kind === 'unary' && e.op === '*') return this.exprElemRawType(e.operand, fn);
    const raw = this.exprRawType(e, fn);
    if (!raw) return null;
    const s = this.declarationSpelling(raw);
    // Array spelling (`z_word_t[5]`, `ush[]`): drop the dimensions.
    if (s.includes('[')) {
      return s.replace(/\[[^\]]*\]/g, ' ').trim() || null;
    }
    // A C array declaration keeps its *element* spelling as the bare
    // `rawType` (`uint32_t S[8]` stores `uint32_t`), so indexing it yields
    // that spelling directly. Pointer variables still go through the
    // pointee-type strip below.
    if (e.kind === 'var') {
      const v = fn.lookup(e.name);
      if (v && v.isArray) return s;
      const g = this.globals.get(e.name);
      if (g && ((g.isArray) || (g.decl && g.decl.isArray))) return s;
    }
    return this.pointerElemRawType(s);
  },

  /**
   * Raw (unnormalised) static type spelling of an integer expression, or null.
   * Signedness survives only in the declared spelling (`unsigned int`,
   * `uint64_t`), because the codegen word classes are just `int`/`string`/
   * `ptr`/`float`.
   * @param {any} e @param {Fn} fn @returns {string|null}
   */
  exprRawType(e, fn) {
    if (!e) return null;
    switch (e.kind) {
      case 'var': {
        const v = fn.lookup(e.name);
        if (v) return v.rawType || v.type || null;
        const g = this.globals.get(e.name);
        if (g) return (g.decl && (g.decl.rawType || g.decl.type)) || g.type || null;
        if (fn.owner) {
          const raw = this.classFieldRawType(fn.owner, e.name);
          if (raw) return raw;
          const stat = this.staticMemberFor(fn.owner, e.name);
          if (stat) return stat.type || null;
        }
        return null;
      }
      case 'member': {
        const sm = this.qualifiedStaticMember(e, fn);
        if (sm) return sm.type || null;
        const cls = this.objectClass(e.object, fn);
        if (cls) {
          const raw = this.classFieldRawType(cls, e.name);
          if (raw) return raw;
          const stat = this.staticMemberFor(cls, e.name);
          if (stat) return stat.type || null;
        }
        return null;
      }
      case 'cast': return e.type || null;
      case 'index': return this.exprElemRawType(e, fn);
      case 'postinc':
      case 'preinc':
        return this.exprRawType(e.operand, fn);
      case 'unary':
        if (e.op === '*') return this.exprElemRawType(e.operand, fn);
        return this.exprRawType(e.operand, fn);
      case 'binary': {
        // Usual arithmetic conversions: promote narrow integers to `int`, then
        // pick the wider operand; equal widths mix to unsigned. Returning a
        // narrow operand's spelling here would truncate a wider result (e.g.
        // `z_crc_t ^ z_word_t` must stay 64-bit).
        const l = this.exprRawType(e.left, fn);
        const r = this.exprRawType(e.right, fn);
        if (e.op === '<<' || e.op === '>>') {
          const ld0 = this.cIntDesc(l);
          if (!ld0 || ld0.bits <= 32) return 'int';
          return ld0.unsigned ? 'unsigned long' : 'long';
        }
        if (e.op === '==' || e.op === '!=' || e.op === '<' || e.op === '<=' ||
            e.op === '>' || e.op === '>=' || e.op === '&&' || e.op === '||') {
          return 'int';
        }
        const ld = this.cIntDesc(l);
        const rd = this.cIntDesc(r);
        if (ld && rd) {
          const bits = Math.max(ld.bits, rd.bits);
          let unsigned;
          if (ld.bits > rd.bits) unsigned = ld.unsigned;
          else if (rd.bits > ld.bits) unsigned = rd.unsigned;
          else unsigned = ld.unsigned || rd.unsigned;
          if (bits > 32) return unsigned ? 'unsigned long' : 'long';
          return unsigned ? 'unsigned int' : 'int';
        }
        if (l && this.cIntBits(l) === 0) return l;
        if (r && this.cIntBits(r) === 0) return r;
        return l || r;
      }
      case 'cond':
        return this.exprRawType(e.then, fn) || this.exprRawType(e.else, fn);
      case 'call': {
        const f = this.resolveCallTarget(e.callee, e.args || [], fn, 'function');
        return f ? (f.retType || null) : null;
      }
      default: return null;
    }
  },

  /**
   * True when an integer expression has an unsigned type. A literal whose
   * exact value does not fit in a signed 64-bit word (for example
   * `0xffffffffffffffffULL`) is unsigned too.
   * @param {any} e @param {Fn} fn
   */
  isUnsignedExpr(e, fn) {
    if (!e) return false;
    if (e.kind === 'num') {
      return e.big !== undefined && e.big >= (1n << 63n);
    }
    if (e.kind === 'cast') return isUnsignedCType(e.type);
    if (e.kind === 'binary') {
      if (this.isUnsignedExpr(e.left, fn) || this.isUnsignedExpr(e.right, fn)) {
        return true;
      }
    }
    if (e.kind === 'unary') return this.isUnsignedExpr(e.operand, fn);
    if (e.kind === 'cond') {
      return this.isUnsignedExpr(e.then, fn) || this.isUnsignedExpr(e.else, fn);
    }
    const raw = this.exprRawType(e, fn);
    if (!raw) return false;
    const desc = this.cIntDesc(raw);
    return !!(desc && desc.unsigned);
  },

  /**
   * Bit width of a C/C++ integer type spelling under this compiler's data
   * model (LP64: `int` is 32 bits, `long`/`size_t` are 64). Returns 0 for
   * non-integer types (pointers, classes, floating point, unknown names).
   * @param {string} type
   */
  cIntBits(type) {
    if (!type) return 0;
    const key = String(type);
    const hit = this.cIntBitsCache?.get(key);
    if (hit !== undefined) return hit;
    const value = this.cIntBitsUncached(key);
    (this.cIntBitsCache ??= new Map()).set(key, value);
    return value;
  },

  /** @param {string} type */
  cIntBitsUncached(type) {
    let s = String(type);
    if (typeof this.expandTypeAliasSpelling === 'function') {
      s = this.expandTypeAliasSpelling(s);
    }
    s = s
      .replace(/\b(?:const|volatile|register|static|mutable|extern|inline)\b/g, ' ')
      .replace(/[()]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    // Any pointer/reference/array spelling is word-sized, not an integer.
    if (!s || /[*&\[\]]/.test(s)) return 0;
    const base = s.replace(/^.*::/, '').trim();
    if (/^(?:bool|_Bool)$/.test(base)) return 8;
    if (/\b(?:char8_t|int8_t|uint8_t)\b/.test(base) ||
        /^(?:signed |unsigned )?char$/.test(base)) return 8;
    if (/\b(?:int16_t|uint16_t)\b/.test(base) ||
        /^(?:signed |unsigned )?short(?: int)?$/.test(base)) return 16;
    if (/\b(?:int32_t|uint32_t|wchar_t|char32_t)\b/.test(base) ||
        /^(?:signed |unsigned )?int$/.test(base) ||
        /^(?:signed|unsigned)$/.test(base)) return 32;
    if (/\b(?:int64_t|uint64_t|intptr_t|uintptr_t|size_t|ssize_t|ptrdiff_t|intmax_t|uintmax_t)\b/.test(base) ||
        /^(?:signed |unsigned )?long(?: long)?(?: int)?$/.test(base)) return 64;
    return 0;
  },

  /**
   * Integer type descriptor `{bits, unsigned}` for a declared spelling, after
   * C integer promotion (types narrower than `int` become `int`).
   * @param {string} type
   * @returns {{bits:number, unsigned:boolean}|null}
   */
  cIntDesc(type) {
    // Typedefs carry signedness too (`typedef unsigned z_crc_t;`), so resolve
    // aliases before classifying.
    let s = type;
    if (typeof this.expandTypeAliasSpelling === 'function') {
      s = this.expandTypeAliasSpelling(s);
    }
    const bits = this.cIntBits(s);
    if (!bits) return null;
    // Integer promotion: everything narrower than int is evaluated as int.
    if (bits < 32) return { bits: 32, unsigned: false };
    return { bits, unsigned: isUnsignedCType(s) };
  },

  /**
   * Usual arithmetic conversions between two integer descriptors.
   * @param {{bits:number, unsigned:boolean}|null} l
   * @param {{bits:number, unsigned:boolean}|null} r
   */
  cUsualArith(l, r) {
    if (!l) return r;
    if (!r) return l;
    if (l.bits === r.bits) return { bits: l.bits, unsigned: l.unsigned || r.unsigned };
    const hi = l.bits > r.bits ? l : r;
    const lo = l.bits > r.bits ? r : l;
    // A signed type of higher rank can represent every value of the unsigned
    // type of lower rank, so the signed type wins.
    if (!hi.unsigned) return hi;
    // Unsigned higher rank (or both unsigned) wins.
    return hi.bits > lo.bits ? hi : { bits: hi.bits, unsigned: true };
  },

  /**
   * Result integer descriptor of an expression, following C usual arithmetic
   * conversions. Used to decide whether an arithmetic result needs narrowing
   * to its declared 32-bit (or narrower) type. Returns null when the width is
   * not statically known or the expression is not an integer.
   * @param {any} e @param {Fn} fn
   * @returns {{bits:number, unsigned:boolean}|null}
   */
  cIntResultType(e, fn) {
    if (!e) return null;
    switch (e.kind) {
      case 'binary': {
        if (['==', '!=', '<', '<=', '>', '>=', '===', '!==', '&&', '||'].includes(e.op)) {
          return { bits: 32, unsigned: false };
        }
        // Shifts take their type from the promoted left operand only.
        if (e.op === '<<' || e.op === '>>') {
          return this.cIntResultType(e.left, fn);
        }
        const l = this.cIntResultType(e.left, fn);
        const r = this.cIntResultType(e.right, fn);
        return this.cUsualArith(l, r);
      }
      case 'unary': {
        if (e.op === '&' || e.op === '*' || e.op === '!' || e.op === '++' || e.op === '--') {
          return null;
        }
        const t = this.cIntResultType(e.operand, fn);
        // `~` promotes its operand; unary `+`/`-` follow the promoted type.
        return t;
      }
      case 'cond':
        return this.cUsualArith(this.cIntResultType(e.then, fn),
          this.cIntResultType(e.else, fn));
      case 'assign':
        return this.cIntResultType(e.target, fn);
      case 'num':
        // Numeric suffixes are not retained by the parser, so a literal's
        // exact C type is ambiguous (decimal vs hex, `u`/`l` suffixes). Leave
        // literals unconstrained and let the declared target type narrow the
        // value at assignment/return time.
        return null;
      case 'cast':
        return this.cIntDesc(e.type);
      default:
        return this.cIntDesc(this.exprRawType(e, fn));
    }
  },

  /**
   * True when a `char`-typed expression should print numerically. Values that
   * come from (or are declared as) `unsigned char`/`signed char` are bytes,
   * not characters; plain `char` keeps character printing.
   * @param {any} e @param {Fn} fn
   */
  isNumericCharExpr(e, fn) {
    if (!e || this.exprType(e, fn) !== 'char') return false;
    let raw = null;
    if (e.kind === 'unary' && e.op === '*') raw = this.exprRawType(e.operand, fn);
    else if (e.kind === 'index') raw = this.exprRawType(e.object, fn);
    else raw = this.exprRawType(e, fn);
    if (!raw) return false;
    const base = String(raw)
      .replace(/\b(?:const|volatile)\b/g, '')
      .replace(/\[[^\]]*\]/g, '')
      .replace(/[*&\s]+$/g, '')
      .trim();
    return base === 'unsigned char' || base === 'signed char';
  },

  /** Convert the value in x0 from `from` to `to` (no-op when equal). */

  coerce(from, to) {
    const a = this.a;
    if (from === to) return to;
    if (to === 'float' && from === 'int') {
      a.emit(this.enc.scvtf(0, 0));
      a.emit(this.enc.fmovToGpr(0, 0));
    } else if (to === 'int' && from === 'float') {
      a.emit(this.enc.fmovFromGpr(0, 0));
      a.emit(this.enc.fcvtzs(0, 0));
    }
    return to;
  },

  /**
   * Best-effort static type of an expression for template argument inference.
   * Unlike `exprType()` this keeps class names, which pointer parameters need.
   * @param {any} e @param {Fn} fn @returns {string}
   */
  inferExprType(e, fn) {
    if (!e) return 'int';
    switch (e.kind) {
      case 'num': return e.float ? 'float' : 'int';
      case 'str': return 'string';
      case 'new': return e.type || 'int';
      case 'cast': return e.type || 'int';
      case 'var': {
        const v = fn.lookup(e.name);
        if (v && v.class) return v.class;
        if (v && v.type) return v.type;
        return 'int';
      }
      case 'unary':
        if (e.op === '&' || e.op === '*') return this.inferExprType(e.operand, fn);
        return this.exprType(e, fn);
      default:
        return this.exprType(e, fn);
    }
  },

  /**
   * Does `name` spell a type that a single-argument call binds as a
   * functional cast? Builtin numerics and fixed-width typedefs
   * (`isTypeCastName`), declared enum types (`chars_format(1 << 5)`), and
   * global alias typedefs resolving to either (`slot_id(x)`).
   * @param {string} name @returns {boolean}
   */
  isCastCall(name) {
    if (!name) return false;
    const n = String(name).replace(/^\s*::/, '').replace(/\s*::\s*/g, '::').trim();
    if (isTypeCastName(n)) return true;
    if (this.enumDeclForType(n)) return true;
    const canon = this.canonicalBase ? this.canonicalBase(n) : n;
    return canon !== n && this.isCastCall(canon);
  },

  /**
   * Enum declaration named by a type spelling, matching either the full
   * qualified name or the short form.
   * @param {string} type @returns {any|null}
   */
  enumDeclForType(type) {
    if (!this.enumDecls) return null;
    const base = this.baseTypeName(type).replace(/\s*::\s*/g, '::');
    if (this.enumDecls.has(base)) return this.enumDecls.get(base);
    const short = base.replace(/^.*::/, '').trim();
    return short && this.enumDecls.has(short) ? this.enumDecls.get(short) : null;
  },

  /**
   * Is a single-argument call to `name` a functional cast usable in a
   * constant expression (`uint64_t(x)`, `size_t(n)`, `chars_format(1 << 5)`,
   * `double(v)`)? The callee must spell a numeric type or a fixed-width
   * typedef (`canonicalNumericBase` normalizes), or name a declared enum
   * type (an `int-to-enum` or `enum-to-int` value conversion).
   * @param {string} name @returns {boolean}
   */
  isConstantCastName(name) {
    if (!name) return false;
    const base = String(name).replace(/\s*::\s*/g, '::').replace(/^::/, '').trim();
    if (this.enumDeclForType(base)) return true;
    const canon = this.canonicalNumericBase(base);
    switch (canon) {
      case 'char': case 'signed char': case 'unsigned char':
      case 'short': case 'unsigned short':
      case 'int': case 'unsigned int':
      case 'long': case 'unsigned long':
      case 'long long': case 'unsigned long long':
      case 'wchar_t': case 'char16_t': case 'char32_t':
      case 'bool':
      case 'float': case 'double':
        return true;
      default:
        // A typedef alias (`slot_id`) resolves through the global alias table.
        if (canon !== base && this.canonicalBase) {
          return this.isConstantCastName(this.canonicalBase(base));
        }
        return false;
    }
  },

  /**
   * Canonical spelling of a numeric type, so fixed-width typedefs and their
   * underlying builtin (`int32_t` and `int`) compare equal.
   * @param {string} type @returns {string}
   */
  canonicalNumericBase(type) {
    const b = String(type || '').replace(/\s+/g, ' ').trim();
    switch (b) {
      case 'int8_t': case 'signed char': return 'signed char';
      case 'uint8_t': case 'unsigned char': return 'unsigned char';
      case 'int16_t': case 'short': case 'short int': case 'signed short': return 'short';
      case 'uint16_t': case 'unsigned short': case 'unsigned short int': return 'unsigned short';
      case 'int32_t': case 'int': case 'signed': case 'signed int': return 'int';
      case 'uint32_t': case 'unsigned': case 'unsigned int': return 'unsigned int';
      case 'int64_t': case 'long': case 'long int': case 'ssize_t':
      case 'intptr_t': case 'ptrdiff_t': return 'long';
      case 'uint64_t': case 'unsigned long': case 'unsigned long int':
      case 'size_t': case 'uintptr_t': return 'unsigned long';
      case 'long long': case 'long long int': case 'signed long long': return 'long long';
      case 'unsigned long long': case 'unsigned long long int': return 'unsigned long long';
      case 'wchar_t': case 'char16_t': case 'char32_t': return b;
      case 'bool': return 'bool';
      default: return b;
    }
  },
};
