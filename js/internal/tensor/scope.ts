/**
 * internal:tensor/scope — nested scopes that dispose what was made inside them.
 *
 * A scope tracks every resource created while it is the innermost open one.
 * When its function returns, it disposes the resources it tracked except the
 * survivors, which move to the enclosing scope so that one further out can
 * still clean them up. When its function throws, it disposes everything it
 * tracked and rethrows. A kept resource leaves every open scope and becomes
 * its owner's to dispose, which is what makes `keep` mean the same thing at
 * any depth of nesting.
 *
 * The mechanism knows nothing about tensors; it needs only `dispose()`.
 *
 * @internal
 */

/** Something a scope can dispose. */
export interface ScopedResource {
  dispose(): void;
}

/** A stack of open scopes over one kind of resource. */
export class DisposalScopes<T extends ScopedResource> {
  #stack: Set<T>[] = [];
  #is: (value: unknown) => value is T;

  /** `is` recognises a resource inside a function's result. */
  constructor(is: (value: unknown) => value is T) {
    this.#is = is;
  }

  /** How many scopes are open. */
  get depth(): number {
    return this.#stack.length;
  }

  /** Track `resource` in the innermost open scope, if any. */
  track(resource: T): void {
    this.#stack[this.#stack.length - 1]?.add(resource);
  }

  /** Stop tracking `resource` anywhere, as when it was disposed directly. */
  untrack(resource: T): void {
    for (const scope of this.#stack) scope.delete(resource);
  }

  /** Exempt `resource` from every open scope; its owner disposes it. */
  keep<R extends T>(resource: R): R {
    this.untrack(resource);
    return resource;
  }

  /**
   * Run `fn` in a new scope.
   *
   * Resources reachable from the result through arrays, plain objects, `Map`
   * values, and `Set` members survive and move to the enclosing scope; every
   * other resource tracked in this scope is disposed, newest first. `fn` must
   * be synchronous: a scope cannot stay open across an `await`, as other work
   * would run inside it.
   */
  run<R>(fn: () => R): R {
    const scope = new Set<T>();
    this.#stack.push(scope);
    let result: R;
    try {
      result = fn();
    } catch (error) {
      this.#close(scope, new Set());
      throw error;
    }
    if (isThenable(result)) {
      this.#close(scope, new Set());
      throw new TypeError('a disposal scope cannot run an async function; await outside it');
    }
    const survivors = new Set<T>();
    this.#collect(result, survivors, new Set());
    this.#close(scope, survivors);
    return result;
  }

  #close(scope: Set<T>, survivors: Set<T>): void {
    const top = this.#stack.pop();
    if (top !== scope) throw new Error('disposal scopes closed out of order');
    const parent = this.#stack[this.#stack.length - 1];
    const doomed: T[] = [];
    for (const resource of scope) {
      if (survivors.has(resource)) parent?.add(resource);
      else doomed.push(resource);
    }
    for (let i = doomed.length - 1; i >= 0; i--) doomed[i]!.dispose();
  }

  #collect(value: unknown, into: Set<T>, seen: Set<object>): void {
    if (this.#is(value)) {
      into.add(value);
      return;
    }
    if (value === null || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value) || value instanceof Set) {
      for (const item of value) this.#collect(item, into, seen);
    } else if (value instanceof Map) {
      for (const item of value.values()) this.#collect(item, into, seen);
    } else if (
      Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null
    ) {
      for (const item of Object.values(value)) this.#collect(item, into, seen);
    }
  }
}

function isThenable(value: unknown): boolean {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}
