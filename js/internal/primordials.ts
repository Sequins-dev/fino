/**
 * internal:primordials — JavaScript intrinsics captured before user code runs.
 *
 * Builtins share their Realm's globals and prototypes with the user code that
 * calls them, and user code may replace any of them (`Array.prototype.map`,
 * `RegExp.prototype.exec`, `globalThis.String`, ...). `internal:bootstrap`
 * imports this module first, so the references here are the original
 * intrinsics, and a builtin loaded lazily later still receives them from the
 * Realm's module cache.
 *
 * Prototype methods are uncurried: `ArrayPrototypeMap(array, fn)` calls the
 * original method with `array` as its receiver, without looking anything up
 * on `array` or on `Function.prototype`. Iteration protocols (`for...of`,
 * spread, destructuring of arrays) still consult tamperable iterator
 * prototypes, so code relying on primordials should index arrays directly.
 * Likewise `RegExp.prototype.test`, `String.prototype.match` and friends look
 * up `exec` on the receiver, so only `RegExpPrototypeExec` is offered.
 *
 * Primordials keep builtin behaviour predictable; they are not themselves an
 * authority boundary. Anything that grants authority is decided in Rust from
 * data it reads without running JavaScript.
 *
 * @internal
 */

import { structuredClone as cloneIntrinsic } from '../globals/encoding.ts';

type Uncurried<F> = F extends (this: infer T, ...args: infer A) => infer R
  ? (self: T, ...args: A) => R
  : never;

const { bind, call } = Function.prototype;
// `call.bind(fn)` is a bound function whose target is the original `call`, so
// invoking it never consults `Function.prototype.call` again.
const uncurryThis = bind.bind(call) as <F extends (this: never, ...args: never[]) => unknown>(
  fn: F,
) => Uncurried<F>;

/** Uncurried `Function.prototype.apply` as `Reflect.apply`. @internal */
export const ReflectApply = Reflect.apply;
/** Original `Reflect.ownKeys`. @internal */
export const ReflectOwnKeys = Reflect.ownKeys;

/** Original `Array.isArray`. @internal */
export const ArrayIsArray = Array.isArray;
/** Uncurried `Array.prototype.map`. @internal */
export const ArrayPrototypeMap = uncurryThis(Array.prototype.map) as <T, U>(
  array: readonly T[],
  fn: (value: T, index: number) => U,
) => U[];
/** Uncurried `Array.prototype.filter`. @internal */
export const ArrayPrototypeFilter = uncurryThis(Array.prototype.filter) as <T>(
  array: readonly T[],
  fn: (value: T, index: number) => unknown,
) => T[];
/** Uncurried `Array.prototype.push`. @internal */
export const ArrayPrototypePush = uncurryThis(Array.prototype.push) as <T>(
  array: T[],
  ...items: T[]
) => number;
/** Uncurried `Array.prototype.includes`. @internal */
export const ArrayPrototypeIncludes = uncurryThis(Array.prototype.includes) as <T>(
  array: readonly T[],
  value: T,
) => boolean;
/** Uncurried `Array.prototype.slice`. @internal */
export const ArrayPrototypeSlice = uncurryThis(Array.prototype.slice) as <T>(
  array: readonly T[],
  start?: number,
  end?: number,
) => T[];

/** Original `Object.freeze`. @internal */
export const ObjectFreeze = Object.freeze;
/** Original `Object.create`. @internal */
export const ObjectCreate = Object.create;
/** Original `Object.keys`. @internal */
export const ObjectKeys = Object.keys;
/** Original `Object.hasOwn`. @internal */
export const ObjectHasOwn = Object.hasOwn;
/** Original `Object.defineProperty`. @internal */
export const ObjectDefineProperty = Object.defineProperty;
/** Original `Object.getOwnPropertyDescriptor`. @internal */
export const ObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;

/**
 * Define an own enumerable, writable, configurable data property at array
 * index `index`, bypassing any `Array.prototype[index]` setter and using a
 * null-prototype descriptor so `Object.prototype.get`/`set` cannot interfere.
 *
 * @internal
 */
export function defineIndex<T>(array: T[], index: number, value: T): void {
  const descriptor = ObjectCreate(null) as PropertyDescriptor;
  descriptor.value = value;
  descriptor.writable = true;
  descriptor.enumerable = true;
  descriptor.configurable = true;
  ObjectDefineProperty(array, index, descriptor);
}

/** Original `WeakMap` constructor. @internal */
export const WeakMapCtor = WeakMap;
/** Uncurried `WeakMap.prototype.has`. @internal */
export const WeakMapPrototypeHas = uncurryThis(WeakMap.prototype.has) as <K extends WeakKey>(
  map: WeakMap<K, unknown>,
  key: K,
) => boolean;
/** Uncurried `WeakMap.prototype.get`. @internal */
export const WeakMapPrototypeGet = uncurryThis(WeakMap.prototype.get) as <K extends WeakKey, V>(
  map: WeakMap<K, V>,
  key: K,
) => V | undefined;
/** Uncurried `WeakMap.prototype.set`. @internal */
export const WeakMapPrototypeSet = uncurryThis(WeakMap.prototype.set) as <K extends WeakKey, V>(
  map: WeakMap<K, V>,
  key: K,
  value: V,
) => WeakMap<K, V>;

const TypeErrorCtor = TypeError;

/**
 * Deep-copy a plain JSON-like value tree into null-prototype objects and dense
 * own-property arrays in a single pass, reading each own enumerable property
 * once without consulting `Object.prototype`, `Array.prototype[i]` setters,
 * `WeakMap.prototype`, or `globalThis.structuredClone`.
 *
 * @internal
 */
export function clonePlainData<T>(value: T, seen: WeakMap<object, unknown> = new WeakMapCtor()): T {
  if (value === null || typeof value !== 'object') return value;
  if (WeakMapPrototypeHas(seen, value as object)) {
    return WeakMapPrototypeGet(seen, value as object) as T;
  }
  if (ArrayIsArray(value)) {
    const out: unknown[] = [];
    WeakMapPrototypeSet(seen, value, out);
    const length = value.length;
    if (length > 65_536 && ObjectKeys(value).length < length) {
      throw new TypeErrorCtor('clonePlainData: sparse array is too large');
    }
    for (let i = 0; i < length; i++) {
      defineIndex(out, i, ObjectHasOwn(value, i) ? clonePlainData(value[i], seen) : undefined);
    }
    return out as unknown as T;
  }
  const out = ObjectCreate(null) as Record<string, unknown>;
  WeakMapPrototypeSet(seen, value as object, out);
  const keys = ObjectKeys(value as object);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    out[key] = clonePlainData((value as Record<string, unknown>)[key], seen);
  }
  return out as T;
}

/** Original `String` conversion function. @internal */
export const StringCtor = String;
/** Original `String.fromCharCode`. @internal */
export const StringFromCharCode = String.fromCharCode;
/** Uncurried `String.prototype.charCodeAt`. @internal */
export const StringPrototypeCharCodeAt = uncurryThis(String.prototype.charCodeAt) as (
  text: string,
  index: number,
) => number;
/** Uncurried `String.prototype.indexOf`. @internal */
export const StringPrototypeIndexOf = uncurryThis(String.prototype.indexOf) as (
  text: string,
  search: string,
  from?: number,
) => number;
/** Uncurried `String.prototype.lastIndexOf`. @internal */
export const StringPrototypeLastIndexOf = uncurryThis(String.prototype.lastIndexOf) as (
  text: string,
  search: string,
  from?: number,
) => number;
/** Uncurried `String.prototype.startsWith`. @internal */
export const StringPrototypeStartsWith = uncurryThis(String.prototype.startsWith) as (
  text: string,
  search: string,
  position?: number,
) => boolean;
/** Uncurried `String.prototype.endsWith`. @internal */
export const StringPrototypeEndsWith = uncurryThis(String.prototype.endsWith) as (
  text: string,
  search: string,
  endPosition?: number,
) => boolean;
/** Uncurried `String.prototype.slice`. @internal */
export const StringPrototypeSlice = uncurryThis(String.prototype.slice) as (
  text: string,
  start?: number,
  end?: number,
) => string;

/** Original `Number` conversion function. @internal */
export const NumberCtor = Number;
/** Original `Error` constructor. @internal */
export const ErrorCtor = Error;
/** Original `Uint8Array` constructor. @internal */
export const Uint8ArrayCtor = Uint8Array;
/** Original `ArrayBuffer` constructor. @internal */
export const ArrayBufferCtor = ArrayBuffer;
/** Original `decodeURIComponent`. @internal */
export const decodeURIComponentIntrinsic = decodeURIComponent;

/** Uncurried `RegExp.prototype.exec`. @internal */
export const RegExpPrototypeExec = uncurryThis(RegExp.prototype.exec) as (
  pattern: RegExp,
  text: string,
) => RegExpExecArray | null;

/** Original `JSON.stringify`. @internal */
export const JSONStringify = JSON.stringify;
/** Original `JSON.parse`. @internal */
export const JSONParse = JSON.parse;

/** The runtime's `structuredClone`, independent of `globalThis`. @internal */
export const structuredClone = cloneIntrinsic;
