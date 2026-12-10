/**
 * internal:globals/webidl — shared WebIDL interface descriptor patchers.
 *
 * JavaScript `class` syntax leaves prototype methods and getters
 * non-enumerable, derives constructor/method `.length` from default-parameter
 * syntax, and does not install non-configurable constant mirrors on both the
 * constructor and prototype. WHATWG / WebIDL conformance suites (WPT) check
 * those descriptors explicitly.
 *
 * Centralizing the descriptor helpers here keeps `Blob`, `File`, `FileReader`,
 * `WebSocket`, `Performance`, `URL`, `console`, and future WHATWG globals
 * aligned to the same WebIDL property-attribute rules.
 *
 * WebIDL specification: https://webidl.spec.whatwg.org/#es-interfaces
 *
 * @internal
 */

/** Declarative descriptor patch options for a WebIDL interface constructor. */
export interface WebIdlInterfaceOptions {
  /** Value installed on `ctor.prototype[Symbol.toStringTag]`. */
  readonly tag?: string;
  /** Expected `ctor.length` (number of required constructor arguments). */
  readonly constructorLength?: number;
  /** Prototype property keys whose descriptors should be made enumerable. */
  readonly enumerablePrototypeMembers?: readonly PropertyKey[];
  /** Static property keys on `ctor` whose descriptors should be made enumerable. */
  readonly enumerableStaticMembers?: readonly PropertyKey[];
  /** Prototype method names mapped to their required argument count (`fn.length`). */
  readonly memberLengths?: Readonly<Record<string, number>>;
  /** Readonly constants installed on both `ctor` and `ctor.prototype`. */
  readonly constants?: ReadonlyArray<readonly [PropertyKey, unknown]>;
}

/**
 * Set a function's `length` property using standard non-writable,
 * non-enumerable, configurable WebIDL attributes.
 *
 * @internal
 */
export function setFunctionLength(fn: Function, length: number): void {
  Object.defineProperty(fn, 'length', {
    value: length,
    writable: false,
    enumerable: false,
    configurable: true,
  });
}

/**
 * Install `Symbol.toStringTag` on an interface prototype or namespace object
 * (`{ value: tag, writable: false, enumerable: false, configurable: true }`).
 *
 * @internal
 */
export function setPrototypeToStringTag(target: object, tag: string): void {
  Object.defineProperty(target, Symbol.toStringTag, {
    value: tag,
    writable: false,
    enumerable: false,
    configurable: true,
  });
}

/**
 * Mark existing own properties on `target` as `enumerable: true`, preserving
 * all other descriptor fields (`get`/`set`/`value`/`writable`/`configurable`).
 * Missing keys are skipped.
 *
 * @internal
 */
export function makeMembersEnumerable(target: object, names: readonly PropertyKey[]): void {
  for (const name of names) {
    const descriptor = Object.getOwnPropertyDescriptor(target, name);
    if (descriptor === undefined) continue;
    Object.defineProperty(target, name, {
      ...descriptor,
      enumerable: true,
    });
  }
}

/**
 * Set the `.length` property of a method defined on `target`.
 *
 * Missing keys or non-function own data properties are ignored.
 *
 * @internal
 */
export function setMemberLength(target: object, name: PropertyKey, length: number): void {
  const descriptor = Object.getOwnPropertyDescriptor(target, name);
  if (descriptor === undefined || typeof descriptor.value !== 'function') return;
  setFunctionLength(descriptor.value, length);
}

/**
 * Define a WebIDL readonly constant (`writable: false, enumerable: true,
 * configurable: false`) on `target`.
 *
 * @internal
 */
export function defineReadonlyConstant(target: object, name: PropertyKey, value: unknown): void {
  Object.defineProperty(target, name, {
    value,
    writable: false,
    enumerable: true,
    configurable: false,
  });
}

/**
 * Define WebIDL interface constants on both `ctor` and `ctor.prototype`.
 *
 * @internal
 */
export function defineInterfaceConstants(
  ctor: Function,
  constants: ReadonlyArray<readonly [PropertyKey, unknown]>,
): void {
  for (const [name, value] of constants) {
    defineReadonlyConstant(ctor, name, value);
    if (ctor.prototype !== undefined && ctor.prototype !== null) {
      defineReadonlyConstant(ctor.prototype, name, value);
    }
  }
}

/**
 * Apply WebIDL descriptor patches to an interface constructor and its
 * prototype.
 *
 * @internal
 */
export function patchWebIdlInterface(ctor: Function, options: WebIdlInterfaceOptions): void {
  if (options.constructorLength !== undefined) {
    setFunctionLength(ctor, options.constructorLength);
  }
  const proto = ctor.prototype as object | undefined;
  if (proto !== undefined && proto !== null) {
    if (options.tag !== undefined) {
      setPrototypeToStringTag(proto, options.tag);
    }
    if (options.enumerablePrototypeMembers !== undefined) {
      makeMembersEnumerable(proto, options.enumerablePrototypeMembers);
    }
    if (options.memberLengths !== undefined) {
      for (const [name, length] of Object.entries(options.memberLengths)) {
        setMemberLength(proto, name, length);
      }
    }
  }
  if (options.enumerableStaticMembers !== undefined) {
    makeMembersEnumerable(ctor, options.enumerableStaticMembers);
  }
  if (options.constants !== undefined) {
    defineInterfaceConstants(ctor, options.constants);
  }
}
