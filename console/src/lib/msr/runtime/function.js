/**
 * Callable descriptor shared by code, events and scheduled work.
 *
 * A `Function` here is not a syntax form borrowed from an engine. It is an
 * explicit record: identity, signature, optional address, declared effects and
 * an optional in-memory body. The linker can fill `address`; a scheduler can
 * fill `schedule`; an event target can invoke it without knowing which one
 * happened. A descriptor with only an address fails loudly until that address
 * has been loaded, so no call silently becomes a stub.
 */

/** Raised when a callable is missing the body needed at this point. */
export class FunctionError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'FunctionError';
  }
}

/** A callable value with explicit identity, ABI and effects. */
export class Function {
  /**
   * @param {any} [options] descriptor options, or a plain function to wrap
   */
  constructor(options = {}) {
    const spec = typeof options === 'function' ? { invoke: options }
      : (options && typeof options === 'object' ? options : {});
    const impl = typeof spec.invoke === 'function' ? spec.invoke
      : typeof spec.fn === 'function' ? spec.fn : null;

    this.id = spec.id === undefined ? (spec.name || '') : String(spec.id);
    this.name = spec.name === undefined ? this.id : String(spec.name);
    this.symbol = spec.symbol === undefined ? this.id : String(spec.symbol);
    this.kind = spec.kind || 'definition';
    this.params = Array.isArray(spec.params) ? [...spec.params] : [];
    this.result = spec.result === undefined ? null : spec.result;
    this.abi = spec.abi || null;
    this.address = spec.address === undefined ? null : spec.address;
    this.effects = Array.isArray(spec.effects) ? [...spec.effects] : [];
    this.schedule = spec.schedule ? { ...spec.schedule } : null;
    this.metadata = spec.metadata ? { ...spec.metadata } : {};
    this.receiver = spec.receiver === undefined ? null : spec.receiver;

    /** @type {((...args: any[]) => any)|null} */
    this.impl = impl;
  }

  /** Number of declared parameters, falling back to the body's arity. */
  get arity() {
    if (this.params.length) return this.params.length;
    return this.impl ? this.impl.length : 0;
  }

  /** True when this descriptor has a body that can run in memory now. */
  get callable() {
    return !!this.impl;
  }

  /**
   * Invoke the in-memory body. An address-only descriptor has no body yet and
   * must be loaded through its ABI before it can be called.
   * @param {...any} args
   */
  invoke(...args) {
    if (!this.impl) {
      const label = this.name || this.id || '<anonymous>';
      throw new FunctionError(`function '${label}' has no loaded body`);
    }
    return this.impl.apply(this.receiver, args);
  }

  /**
   * Return a descriptor with a fixed receiver.
   * @param {any} receiver
   */
  bind(receiver) {
    return new Function({ ...this.options(), receiver });
  }

  /** Plain options for cloning and adapters. */
  options() {
    return {
      id: this.id,
      name: this.name,
      symbol: this.symbol,
      kind: this.kind,
      params: [...this.params],
      result: this.result,
      abi: this.abi,
      address: this.address,
      effects: [...this.effects],
      schedule: this.schedule ? { ...this.schedule } : null,
      metadata: { ...this.metadata },
      receiver: this.receiver,
      invoke: this.impl,
    };
  }

  /** Serializable view without the executable body. */
  toJSON() {
    const value = this.options();
    value.invoke = undefined;
    return value;
  }
}

/**
 * Normalize a descriptor, plain function or object with `handleEvent`.
 * @param {any} value
 */
export function defineFunction(value) {
  if (value instanceof Function) return value;
  if (typeof value === 'function') return new Function({ invoke: value });
  if (value && typeof value === 'object' && typeof value.handleEvent === 'function') {
    return new Function({ invoke: value.handleEvent, receiver: value });
  }
  if (value && typeof value === 'object') return new Function(value);
  throw new FunctionError('function descriptor must be a function or an options object');
}

/**
 * Flat factory for compiled code: a descriptor is just a name/address map.
 * No object literal, array or `new` is needed at the call site.
 * @param {string} name @param {string} symbol @param {number} address
 * @param {string|null} [abi]
 */
export function defineFunctionAddress(name, symbol, address, abi = null) {
  return new Function({
    id: name, name, symbol, address, abi, kind: 'address',
  });
}

/**
 * Flat factory for a descriptor whose body is a top-level function value.
 * @param {string} name @param {any} body @param {string|null} [abi]
 */
export function defineFunctionBody(name, body, abi = null) {
  return new Function({
    id: name, name, symbol: name, abi, invoke: body,
  });
}

/**
 * Invoke any supported callable shape with one rule.
 * @param {any} fn
 * @param {any[]} [args]
 * @param {any} [receiver]
 */
export function invokeFunction(fn, args = [], receiver = null) {
  const values = Array.isArray(args) ? args
    : (args === undefined || args === null ? [] : [args]);
  if (fn instanceof Function) {
    return (receiver === null ? fn : fn.bind(receiver)).invoke(...values);
  }
  if (typeof fn === 'function') {
    return receiver === null ? fn(...values) : fn.apply(receiver, values);
  }
  if (fn && typeof fn.invoke === 'function') {
    return receiver === null ? fn.invoke(...values) : fn.invoke.apply(receiver, values);
  }
  if (fn && typeof fn.handleEvent === 'function') {
    return invokeFunction(fn.handleEvent, values, fn);
  }
  throw new FunctionError('value is not callable');
}

/** Publish our `Function` definition on `target`. @param {any} [target] */
export function installFunction(target = globalThis) {
  target.Function = Function;
  return Function;
}
