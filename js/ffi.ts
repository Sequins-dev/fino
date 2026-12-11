/**
 * fino:ffi — native library binding, raw pointers, callbacks, and C structs.
 *
 * This module exposes Fino's low-level C ABI surface. It is intended for
 * built-in runtime modules and advanced applications that need to load system
 * libraries, call native functions, pass raw pointers, describe by-value
 * structs, or expose JavaScript callbacks to native code.
 *
 * Prefer a higher-level `fino:*` module when one exists. FFI signatures are not
 * checked against native headers, and mistakes in parameter types, return
 * types, pointer lifetimes, struct layout, callback lifetimes, or ownership
 * rules can corrupt memory or crash the process.
 *
 * ## Design
 *
 * Dynamic symbol resolution (`dlopen`, `ffiFunction`), raw memory access
 * (`Pointer`), native closures (`FfiCallback`), and destructor-backed pointer
 * ownership (`FfiResource`) delegate to the minimal Rust `internal:ffi-native`
 * bridge. C struct layout computation and field access (`structType`) run in
 * TypeScript over `ArrayBuffer` and `DataView`, passing a plain layout
 * descriptor to Rust only when a `StructType` is used by value in a native
 * signature.
 *
 * Native functions use the platform C calling convention. Buffers passed to
 * native code must stay alive until native code has finished reading or writing
 * them, and memory returned by native libraries must be released with the
 * matching native API.
 *
 * ## Example
 *
 * ```ts no_run
 * import { dlopen } from 'fino:ffi';
 *
 * const libc = dlopen(null, {
 *   getpid: { parameters: [], result: 'i32' },
 * });
 *
 * console.log(libc.symbols.getpid());
 * ```
 */
import * as native from 'internal:ffi-native';
import {
  ArrayIsArray,
  ObjectCreate,
  ObjectDefineProperty,
  ObjectFreeze,
  ObjectHasOwn,
  WeakMapCtor,
  WeakMapPrototypeGet,
  WeakMapPrototypeSet,
  defineIndex,
} from 'internal:primordials';

const { bind, call } = Function.prototype;
const uncurry = bind.bind(call) as <F extends (this: never, ...args: never[]) => unknown>(
  fn: F,
) => F extends (this: infer T, ...args: infer A) => infer R ? (self: T, ...args: A) => R : never;

const ArrayBufferCtor = ArrayBuffer;
const ArrayBufferIsView = ArrayBuffer.isView;
const BigIntCtor = BigInt;
const BigIntAsIntN = BigInt.asIntN;
const BigIntAsUintN = BigInt.asUintN;
const DataViewCtor = DataView;
const ErrorCtor = Error;
const MapCtor = Map;
const MapPrototypeGet = uncurry(Map.prototype.get) as <K, V>(
  map: Map<K, V>,
  key: K,
) => V | undefined;
const MapPrototypeHas = uncurry(Map.prototype.has) as <K>(map: Map<K, unknown>, key: K) => boolean;
const MapPrototypeSet = uncurry(Map.prototype.set) as <K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
) => Map<K, V>;
const MathCeil = Math.ceil;
const MathTrunc = Math.trunc;
const NumberCtor = Number;
const NumberIsFinite = Number.isFinite;
const StringCtor = String;
const TypeErrorCtor = TypeError;
const Uint8ArrayCtor = Uint8Array;
const Uint16ArrayCtor = Uint16Array;

const LITTLE_ENDIAN = new Uint8ArrayCtor(new Uint16ArrayCtor([1]).buffer)[0] === 1;
const POINTER_SIZE = 8;
const STRUCT_LAYOUT_KEY = '__finoFfiStructLayout';

/**
 * String descriptor for a scalar or pointer-shaped C ABI type.
 *
 * Integer descriptors use the matching C width. `usize` and `isize` marshal
 * results as JavaScript `number`; use `usizeBig` or `isizeBig` when the full
 * pointer-sized range must round-trip as `bigint`.
 *
 * `pointer` represents an opaque `void*` and crosses JS as `NativePointer`.
 * `buffer` passes an `ArrayBuffer` or typed-array backing-store address as a
 * `void*` parameter. `ignoredPointer` is for callbacks that receive a pointer
 * parameter but intentionally do not materialize it in JavaScript.
 */
export type NativeTypeName =
  | 'void'
  | 'bool'
  | 'u8'
  | 'i8'
  | 'u16'
  | 'i16'
  | 'u32'
  | 'i32'
  | 'u64'
  | 'i64'
  | 'usize'
  | 'isize'
  | 'usizeBig'
  | 'isizeBig'
  | 'f32'
  | 'f64'
  | 'pointer'
  | 'ignoredPointer'
  | 'buffer';

/**
 * Native type descriptor accepted in parameter and result positions.
 *
 * `structType()` values may be used by `dlopen()` and `ffiFunction()` for
 * by-value struct parameters and return values. `FfiCallback` does not
 * currently support struct parameters or struct returns.
 */
export type NativeTypeDescriptor = NativeTypeName | StructType;

/**
 * Native function signature metadata passed to `dlopen()` and `ffiFunction()`.
 *
 * A symbol descriptor maps the JavaScript call boundary to the native ABI.
 * `parameters` lists positional native argument descriptors; `result` describes
 * the return type and should be `'void'` for functions that do not return a
 * value.
 */
export interface NativeSymbolSpec {
  /** Positional native parameter descriptors in C call order. */
  parameters?: readonly NativeTypeDescriptor[];
  /** Native return descriptor. */
  result?: NativeTypeDescriptor;
  /** Legacy compatibility flag. Use `async` for new bindings. */
  nonblocking?: boolean;
  /**
   * Run the call on Fino's native blocking pool and return a `Promise`.
   *
   * Use this for long-running calls or functions that may block on I/O. Do not
   * pass pointers to short-lived stack-like JS buffers unless those buffers are
   * retained until the promise settles.
   */
  async?: boolean;
  /**
   * Enable V8 Fast API dispatch when the signature supports it.
   *
   * Defaults to `true`. Set this to `false` for native functions that may
   * synchronously call back into JavaScript through an `FfiCallback`, because
   * those calls need the normal V8 handle-scope path.
   */
  fast?: boolean;
  /**
   * Number of fixed parameters before variadic arguments.
   *
   * Variadic C functions require a variadic libffi call interface on some
   * platforms. For example, `fcntl(fd, cmd, ...)` has two fixed parameters.
   */
  variadic?: number;
}

/** Map of C symbol names to native call signatures. */
export type NativeSymbolMap = Record<string, NativeSymbolSpec>;

/**
 * Callable JavaScript wrappers for symbols loaded from a dynamic library.
 *
 * The runtime validates and marshals arguments according to the symbol's
 * descriptor on each call. Synchronous symbols return their native result
 * directly; symbols marked `async: true` return a `Promise`.
 */
export type NativeBindings<TSymbols extends NativeSymbolMap> = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [K in keyof TSymbols]: (...args: any[]) => any;
};

/**
 * Raw native code pointers for symbols loaded from a dynamic library.
 *
 * These pointers are useful when a C API needs another function pointer, but
 * they should not be called or dereferenced manually.
 */
export type NativeSymbolPointers<TSymbols extends NativeSymbolMap> = {
  [K in keyof TSymbols]: ArrayBuffer;
};

/**
 * Handle returned by `dlopen()`.
 *
 * The handle keeps the native library open for as long as any bound function
 * may be called. `symbols` contains callable wrappers, while `pointers`
 * contains raw pointer-sized buffers for the resolved symbol addresses.
 */
export interface DynamicLibrary<TSymbols extends NativeSymbolMap = NativeSymbolMap> {
  /** Bound native symbols keyed by their C symbol name. */
  symbols: NativeBindings<TSymbols>;
  /** Raw symbol addresses keyed by their C symbol name. */
  pointers: NativeSymbolPointers<TSymbols>;
  /** Unload the library handle; further symbol calls throw an `Error`. */
  close(): void;
}

/**
 * A native pointer value: an 8-byte `ArrayBuffer` holding the address as a
 * little-endian `u64`, or `null` for the C null pointer.
 *
 * `ArrayBufferView` values may be passed where a pointer to the view's first
 * byte is required. The view's `byteOffset` is included in the address.
 */
export type NativePointer = ArrayBuffer | ArrayBufferView | null;

/** Metadata for one field in a `StructType`. */
export interface StructFieldInfo {
  /** Field name used by `get()`, `set()`, and `offsetOf()`. */
  name: string;
  /** Byte offset from the start of the struct. */
  offset: number;
  /** Field width in bytes. */
  size: number;
}

/**
 * By-value C struct descriptor returned by `structType()`.
 *
 * Struct values are represented as `ArrayBuffer`s containing the native byte
 * layout. The descriptor can allocate a correctly sized buffer, read and write
 * fields, report offsets, and be used as a `dlopen()` or `ffiFunction()`
 * parameter or result descriptor.
 */
export interface StructType {
  /** Total struct size in bytes, including trailing padding. */
  readonly size: number;
  /** Struct alignment in bytes. */
  readonly align: number;
  /** Field metadata in declaration order. */
  readonly fields: readonly StructFieldInfo[];
  /** Allocate a zero-filled `ArrayBuffer` with this struct's size. */
  alloc(): ArrayBuffer;
  /**
   * Read a field value from a struct buffer.
   *
   * Nested struct fields are returned as copied `ArrayBuffer`s. Pointer fields
   * are returned as `NativePointer` values. 64-bit integer and pointer-sized
   * integer fields are returned as `bigint`.
   */
  get(buffer: ArrayBuffer | ArrayBufferView, field: string): unknown;
  /**
   * Write a field value into a struct buffer.
   *
   * The buffer must be large enough to contain the target field at its native
   * offset. Nested struct fields accept a buffer with the nested layout.
   */
  set(buffer: ArrayBuffer | ArrayBufferView, field: string, value: unknown): void;
  /** Return the byte offset of a named field. */
  offsetOf(field: string): number;
}

/** Object-form field descriptor accepted by `structType()`. */
export interface StructFieldDescriptor {
  /** Field name. */
  name: string;
  /** Field type, another `StructType`, or `'bytes'` for explicit padding. */
  type: NativeTypeDescriptor | 'bytes';
  /**
   * Explicit byte offset. When omitted, the field is naturally aligned after
   * the previous field.
   */
  offset?: number;
  /** Padding byte count when `type` is `'bytes'`. */
  size?: number;
}

/** Tuple-form field descriptor accepted by `structType()`. */
export type StructFieldTuple = readonly [name: string, type: NativeTypeDescriptor];

/** Field descriptor accepted by `structType()`. */
export type StructField = StructFieldTuple | StructFieldDescriptor;

/** An explicitly owned native pointer, also released during Realm teardown. */
export interface FfiOwnedPointer {
  /** Borrowed native pointer; do not use after disposal. */
  readonly pointer: ArrayBuffer;
  /** Release this ownership reference once. */
  close(): void;
  /** Release the ownership reference at scope exit. */
  [Symbol.dispose](): void;
}

/**
 * Owns a callback's native code independently of its JavaScript registration.
 *
 * Keep this lease alive until the native API has acknowledged that it will no
 * longer call the pointer and its last invocation has returned. A resolved
 * promise inside the JavaScript handler is not that acknowledgement. Ordinary
 * leases must finish before the owning Realm shuts down. Use native block
 * copies when an Apple API needs ownership that outlives the Realm.
 */
export interface FfiCallbackLease extends FfiOwnedPointer {}

/** Callback object returned by `new FfiCallback()`. */
export interface FfiCallbackHandle {
  /** Native function pointer to pass to C APIs. */
  readonly pointer: ArrayBuffer;
  /** Acquire independent native ownership; throws after close. */
  lease(): FfiCallbackLease;
  /**
   * Create an Apple Objective-C block with native copy/dispose ownership.
   *
   * The block inserts its implicit first argument automatically. Native block
   * copies retain the callback code independently; close revokes JavaScript
   * invocation but copied blocks remain safe until their native release.
   *
   * Each resource transfers one owned native reference to the block. `release`
   * must point to a synchronous C `void(void*)` destructor that never calls JS;
   * it runs on the thread releasing the last block copy. Descriptors are
   * validated before ownership transfers. Throws outside macOS.
   *
   * Close the returned block to release its JS-owned reference. Realm teardown
   * also releases outstanding ownership roots; native copies may outlive it.
   */
  block(resources?: readonly { pointer: ArrayBuffer; release: ArrayBuffer }[]): FfiOwnedPointer;
  /**
   * Revoke JavaScript invocation and release the callback's code reference.
   *
   * Outstanding leases keep the native entry point valid; later calls return a
   * zero/null result without invoking JavaScript. Already-running handlers may
   * finish. Without a lease, native code must have stopped using `pointer`
   * before close. The method is idempotent.
   */
  close(): void;
  /** Dispose hook used by `using` declarations. */
  [Symbol.dispose](): void;
}

/**
 * Pointer and raw-memory helper API exposed as `Pointer`.
 *
 * Pointer helpers dereference raw addresses. They do not validate that the
 * address is allocated, correctly aligned, or large enough for the requested
 * access.
 */
export interface PointerApi {
  /** The C null pointer. */
  null(): null;
  /**
   * Backing-store address of a buffer as a `bigint`. For views, `byteOffset` is
   * applied so the address points at element 0.
   */
  addr(source: ArrayBuffer | ArrayBufferView): bigint;
  /** Pointer arithmetic: a new pointer advanced by `bytes`. */
  offset(ptr: NativePointer, bytes: number): NativePointer;
  /**
   * Take the address of a buffer's backing store as a pointer value. With an
   * `arena`, the address is written into `arena` at `byteOffset` with zero
   * allocation and `undefined` is returned.
   */
  of(
    source: ArrayBuffer | ArrayBufferView,
    arena?: ArrayBuffer | ArrayBufferView,
    byteOffset?: number,
  ): ArrayBuffer | undefined;
  /** Read an unsigned 8-bit integer at `ptr + offset`. */
  readU8(ptr: NativePointer, offset?: number): number;
  /** Read a signed 8-bit integer at `ptr + offset`. */
  readI8(ptr: NativePointer, offset?: number): number;
  /** Read an unsigned 16-bit little-endian integer at `ptr + offset`. */
  readU16(ptr: NativePointer, offset?: number): number;
  /** Read a signed 16-bit little-endian integer at `ptr + offset`. */
  readI16(ptr: NativePointer, offset?: number): number;
  /** Read an unsigned 32-bit little-endian integer at `ptr + offset`. */
  readU32(ptr: NativePointer, offset?: number): number;
  /** Read a signed 32-bit little-endian integer at `ptr + offset`. */
  readI32(ptr: NativePointer, offset?: number): number;
  /** Read an unsigned 64-bit little-endian integer at `ptr + offset`. */
  readU64(ptr: NativePointer, offset?: number): bigint;
  /** Read a signed 64-bit little-endian integer at `ptr + offset`. */
  readI64(ptr: NativePointer, offset?: number): bigint;
  /** Read a 32-bit little-endian float at `ptr + offset`. */
  readF32(ptr: NativePointer, offset?: number): number;
  /** Read a 64-bit little-endian float at `ptr + offset`. */
  readF64(ptr: NativePointer, offset?: number): number;
  /** Dereference a pointer-sized field at `ptr + offset`. */
  readPointer(ptr: NativePointer, offset?: number): NativePointer;
  /** Write an unsigned 8-bit integer at `ptr + offset`. */
  writeU8(ptr: NativePointer, offset: number, value: number | bigint): void;
  /** Write a signed 8-bit integer at `ptr + offset`. */
  writeI8(ptr: NativePointer, offset: number, value: number | bigint): void;
  /** Write an unsigned 16-bit little-endian integer at `ptr + offset`. */
  writeU16(ptr: NativePointer, offset: number, value: number | bigint): void;
  /** Write a signed 16-bit little-endian integer at `ptr + offset`. */
  writeI16(ptr: NativePointer, offset: number, value: number | bigint): void;
  /** Write an unsigned 32-bit little-endian integer at `ptr + offset`. */
  writeU32(ptr: NativePointer, offset: number, value: number | bigint): void;
  /** Write a signed 32-bit little-endian integer at `ptr + offset`. */
  writeI32(ptr: NativePointer, offset: number, value: number | bigint): void;
  /** Write an unsigned 64-bit little-endian integer at `ptr + offset`. */
  writeU64(ptr: NativePointer, offset: number, value: number | bigint): void;
  /** Write a signed 64-bit little-endian integer at `ptr + offset`. */
  writeI64(ptr: NativePointer, offset: number, value: number | bigint): void;
  /** Write a 32-bit little-endian float at `ptr + offset`. */
  writeF32(ptr: NativePointer, offset: number, value: number): void;
  /** Write a 64-bit little-endian float at `ptr + offset`. */
  writeF64(ptr: NativePointer, offset: number, value: number): void;
  /** Write a pointer-sized address at `ptr + offset`. */
  writePointer(ptr: NativePointer, offset: number, value: NativePointer): void;
  /** Copy `len` bytes from `ptr` into a new `Uint8Array`. */
  copyFrom(ptr: NativePointer, len: number): Uint8Array;
  /**
   * Copy bytes from `ptr` into an existing buffer. `len` defaults to the
   * destination's byte length.
   */
  copyFromInto(dest: ArrayBuffer | ArrayBufferView, ptr: NativePointer, len?: number): void;
  /** Copy the bytes of `src` to the native buffer at `ptr`. */
  copyTo(ptr: NativePointer, src: Uint8Array | ArrayBuffer): void;
  /**
   * Create an `ArrayBuffer` that aliases the native memory at `[ptr, ptr + len)`
   * without copying.
   *
   * The native allocation must outlive the buffer unless `onRelease` owns
   * freeing it: it fires exactly once, on the JS thread, after V8 frees the
   * backing store (GC of the buffer, or transfer/detach). Structured clone
   * copies the bytes; transferring detaches the buffer and triggers release.
   */
  view(ptr: NativePointer, len: number, opts?: { onRelease?: () => void }): ArrayBuffer;
}

/** Namespace of pointer and raw-memory helpers. */
export const Pointer: PointerApi = native.Pointer;

/**
 * Own a native pointer using a C `void(void*)` destructor.
 *
 * Disposal is idempotent and Realm teardown releases unclosed resources. The
 * destructor runs before Realm completion is reported, but may run on any
 * reactor thread that owns the Realm. It must not call JavaScript or require
 * thread affinity, and its library must remain loaded until release. The
 * borrowed `pointer` must not be used after close.
 *
 * ```ts no_run
 * using memory = new FfiResource(libc.symbols.malloc(64), libc.pointers.free);
 * ```
 */
export const FfiResource: {
  new (
    pointer: ArrayBuffer,
    release: ArrayBuffer,
    pins?: ArrayBuffer | ArrayBufferView | readonly (ArrayBuffer | ArrayBufferView)[],
  ): FfiOwnedPointer;
} = native.FfiResource;

/**
 * Native callback constructor.
 *
 * Constructed callbacks expose a native function pointer and must be retained
 * for as long as native code may call them. The callback may be closed
 * explicitly or with a `using` declaration.
 *
 * ```ts no_run
 * import { FfiCallback } from 'fino:ffi';
 *
 * using cmp = new FfiCallback(
 *   { parameters: ['pointer', 'pointer'], result: 'i32' },
 *   (left, right) => 0,
 * );
 *
 * nativeApi.symbols.registerComparator(cmp.pointer);
 * ```
 */
export const FfiCallback: {
  new (
    spec: Pick<NativeSymbolSpec, 'parameters' | 'result'>,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    callback: (...args: any[]) => unknown,
  ): FfiCallbackHandle;
} = native.FfiCallback;

/**
 * Open a dynamic library and bind the requested symbols.
 *
 * `path` may be `null` to resolve symbols from the current process. The
 * returned handle exposes callable wrappers in `symbols` and raw symbol
 * addresses in `pointers`.
 *
 * ```ts no_run
 * import { dlopen } from 'fino:ffi';
 *
 * const current = dlopen(null, {
 *   strlen: { parameters: ['buffer'], result: 'usize' },
 * });
 *
 * const input = new TextEncoder().encode('hello\0');
 * console.log(current.symbols.strlen(input));
 * ```
 */
export function dlopen<TSymbols extends NativeSymbolMap = NativeSymbolMap>(
  path: string | null,
  symbols: TSymbols,
): DynamicLibrary<TSymbols> {
  return native.dlopen(path, symbols);
}

/**
 * Bind a function pointer obtained at runtime.
 *
 * `dlopen()` can only reach symbols by name. Function pointers handed back by
 * native code have no name to look up: `vkGetInstanceProcAddr` results,
 * callback fields read out of a C struct, and `FfiCallback.pointer` all need
 * this instead.
 *
 * `pointer` accepts a pointer buffer, an `ArrayBufferView` over one, or a
 * `BigInt` address. The definition is the same shape `dlopen()` takes for a
 * single symbol, including `async`, `fast`, and `variadic`.
 *
 * The returned function keeps nothing alive. Whatever provides the code — a
 * `DynamicLibrary` handle, an `FfiCallback` — must be retained for as long as
 * the function may be called, or the call will jump into freed memory.
 *
 * ```ts no_run
 * import { dlopen, ffiFunction } from 'fino:ffi';
 *
 * const current = dlopen(null, {
 *   strlen: { parameters: ['buffer'], result: 'usize' },
 * });
 *
 * const strlen = ffiFunction(current.pointers.strlen, {
 *   parameters: ['buffer'],
 *   result: 'usizeBig',
 * });
 *
 * console.log(strlen(new TextEncoder().encode('hello\0')));
 * ```
 */
export function ffiFunction(
  pointer: NativePointer | bigint,
  definition: NativeSymbolSpec,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): (...args: any[]) => any {
  return native.ffiFunction(pointer, definition);
}

// ---------------------------------------------------------------------------
// structType — pure TypeScript C layout computation and field access
// ---------------------------------------------------------------------------

type ScalarFieldType = Exclude<NativeTypeName, 'void'>;

interface CompiledField {
  readonly name: string;
  readonly kind: 'value' | 'padding';
  readonly type: ScalarFieldType | StructType;
  readonly nested: CompiledLayout | null;
  readonly offset: number;
  readonly size: number;
  readonly align: number;
}

interface CompiledLayout {
  readonly size: number;
  readonly align: number;
  readonly fields: readonly CompiledField[];
  readonly fieldMap: Map<string, CompiledField>;
}

const structLayouts = new WeakMapCtor<object, CompiledLayout>();

function scalarLayout(type: string): { size: number; align: number } | null {
  switch (type) {
    case 'bool':
    case 'u8':
    case 'i8':
      return { size: 1, align: 1 };
    case 'u16':
    case 'i16':
      return { size: 2, align: 2 };
    case 'u32':
    case 'i32':
    case 'f32':
      return { size: 4, align: 4 };
    case 'u64':
    case 'i64':
    case 'f64':
      return { size: 8, align: 8 };
    case 'usize':
    case 'isize':
    case 'usizeBig':
    case 'isizeBig':
    case 'pointer':
    case 'ignoredPointer':
    case 'buffer':
      return { size: POINTER_SIZE, align: POINTER_SIZE };
    default:
      return null;
  }
}

function alignTo(offset: number, align: number): number {
  if (align <= 1) return offset;
  return MathCeil(offset / align) * align;
}

function toStringStrict(value: unknown, errorMessage: string): string {
  if (typeof value === 'symbol') throw new ErrorCtor(errorMessage);
  return StringCtor(value);
}

function getStringProp(obj: object, name: string): string | undefined {
  if (!ObjectHasOwn(obj, name)) return undefined;
  const val = (obj as Record<string, unknown>)[name];
  if (val === undefined || val === null) return undefined;
  return toStringStrict(val, `${name} must be a string`);
}

function getUsizeProp(obj: object, name: string): number | undefined {
  if (!ObjectHasOwn(obj, name)) return undefined;
  const val = (obj as Record<string, unknown>)[name];
  if (val === undefined || val === null) return undefined;
  if (typeof val === 'symbol' || typeof val === 'bigint') {
    throw new ErrorCtor(`${name} must be an integer`);
  }
  const n = NumberCtor(val);
  if (!NumberIsFinite(n)) throw new ErrorCtor(`${name} must be an integer`);
  const int = MathTrunc(n);
  if (int < 0) throw new ErrorCtor(`${name} must be non-negative`);
  return int;
}

function toInt32(value: unknown): number {
  if (typeof value === 'bigint') return NumberCtor(BigIntAsIntN(32, value));
  if (typeof value === 'symbol') return 0;
  const n = NumberCtor(value);
  return NumberIsFinite(n) ? MathTrunc(n) : 0;
}

function toBigUint64(value: unknown): bigint {
  if (typeof value === 'bigint') return BigIntAsUintN(64, value);
  if (typeof value === 'symbol') return 0n;
  const n = NumberCtor(value);
  return NumberIsFinite(n) ? BigIntAsUintN(64, BigIntCtor(MathTrunc(n))) : 0n;
}

function toBigInt64(value: unknown): bigint {
  if (typeof value === 'bigint') return BigIntAsIntN(64, value);
  if (typeof value === 'symbol') return 0n;
  const n = NumberCtor(value);
  return NumberIsFinite(n) ? BigIntAsIntN(64, BigIntCtor(MathTrunc(n))) : 0n;
}

function toFloat(value: unknown): number {
  if (typeof value === 'bigint') return NumberCtor(value);
  if (typeof value === 'symbol') return 0;
  return NumberCtor(value);
}

function pointerFromValue(value: unknown): bigint {
  if (value === null || value === undefined) return 0n;
  if (value instanceof ArrayBufferCtor) {
    if (value.byteLength < POINTER_SIZE) {
      throw new TypeErrorCtor('Pointer buffer must be at least 8 bytes');
    }
    return cachedDataView(value).getBigUint64(0, LITTLE_ENDIAN);
  }
  if (ArrayBufferIsView(value)) {
    if (value.byteLength < POINTER_SIZE) {
      throw new TypeErrorCtor('Pointer buffer must be at least 8 bytes');
    }
    return cachedDataView(value.buffer).getBigUint64(value.byteOffset, LITTLE_ENDIAN);
  }
  throw new TypeErrorCtor('Expected a pointer buffer (ArrayBuffer) or null');
}

function pointerToValue(address: bigint): ArrayBuffer | null {
  if (address === 0n) return null;
  const ab = new ArrayBufferCtor(POINTER_SIZE);
  cachedDataView(ab).setBigUint64(0, address, LITTLE_ENDIAN);
  return ab;
}

const dataViewCache = new WeakMapCtor<ArrayBufferLike, DataView>();

function cachedDataView(buffer: ArrayBufferLike): DataView {
  let view = WeakMapPrototypeGet(dataViewCache, buffer);
  if (view === undefined) {
    view = new DataViewCtor(buffer);
    WeakMapPrototypeSet(dataViewCache, buffer, view);
  }
  return view;
}

function layoutFromThis(self: unknown): CompiledLayout | undefined {
  if (typeof self !== 'object' || self === null) return undefined;
  return WeakMapPrototypeGet(structLayouts, self);
}

function structAlloc(this: unknown): ArrayBuffer {
  const layout = layoutFromThis(this);
  if (layout === undefined) return undefined as unknown as ArrayBuffer;
  return new ArrayBufferCtor(layout.size);
}

function structOffsetOf(this: unknown, fieldName: string): number {
  const layout = layoutFromThis(this);
  if (layout === undefined) return undefined as unknown as number;
  if (typeof fieldName === 'symbol') throw new ErrorCtor('offsetOf: expected field name');
  const name = StringCtor(fieldName);
  const field = MapPrototypeGet(layout.fieldMap, name);
  if (field === undefined) throw new ErrorCtor(`offsetOf: unknown field '${name}'`);
  return field.offset;
}

function structGet(
  this: unknown,
  buffer: ArrayBuffer | ArrayBufferView,
  fieldName: string,
): unknown {
  const layout = layoutFromThis(this);
  if (layout === undefined) return undefined;
  let rawBuffer: ArrayBufferLike;
  let baseOffset: number;
  let byteLength: number;
  if (buffer instanceof ArrayBufferCtor) {
    rawBuffer = buffer;
    baseOffset = 0;
    byteLength = buffer.byteLength;
  } else if (ArrayBufferIsView(buffer)) {
    rawBuffer = buffer.buffer;
    baseOffset = buffer.byteOffset;
    byteLength = buffer.byteLength;
  } else {
    throw new ErrorCtor('expected an ArrayBuffer or TypedArray');
  }
  if (typeof fieldName === 'symbol') throw new ErrorCtor('get: expected field name');
  const name = StringCtor(fieldName);
  const field = MapPrototypeGet(layout.fieldMap, name);
  if (field === undefined) throw new ErrorCtor(`get: unknown field '${name}'`);
  if (byteLength < field.offset + field.size) {
    throw new ErrorCtor('get: buffer is too small for struct field');
  }
  const offset = baseOffset + field.offset;
  if (field.nested !== null) {
    const out = new ArrayBufferCtor(field.size);
    new Uint8ArrayCtor(out).set(new Uint8ArrayCtor(rawBuffer, offset, field.size));
    return out;
  }
  const view = cachedDataView(rawBuffer);
  switch (field.type) {
    case 'bool':
      return view.getUint8(offset) !== 0;
    case 'u8':
      return view.getUint8(offset);
    case 'i8':
      return view.getInt8(offset);
    case 'u16':
      return view.getUint16(offset, LITTLE_ENDIAN);
    case 'i16':
      return view.getInt16(offset, LITTLE_ENDIAN);
    case 'u32':
      return view.getUint32(offset, LITTLE_ENDIAN);
    case 'i32':
      return view.getInt32(offset, LITTLE_ENDIAN);
    case 'u64':
    case 'usize':
    case 'usizeBig':
      return view.getBigUint64(offset, LITTLE_ENDIAN);
    case 'i64':
    case 'isize':
    case 'isizeBig':
      return view.getBigInt64(offset, LITTLE_ENDIAN);
    case 'f32':
      return view.getFloat32(offset, LITTLE_ENDIAN);
    case 'f64':
      return view.getFloat64(offset, LITTLE_ENDIAN);
    case 'pointer':
    case 'ignoredPointer':
    case 'buffer':
      return pointerToValue(view.getBigUint64(offset, LITTLE_ENDIAN));
    default:
      return undefined;
  }
}

function structSet(
  this: unknown,
  buffer: ArrayBuffer | ArrayBufferView,
  fieldName: string,
  value: unknown,
): void {
  const layout = layoutFromThis(this);
  if (layout === undefined) return;
  let rawBuffer: ArrayBufferLike;
  let baseOffset: number;
  let byteLength: number;
  if (buffer instanceof ArrayBufferCtor) {
    rawBuffer = buffer;
    baseOffset = 0;
    byteLength = buffer.byteLength;
  } else if (ArrayBufferIsView(buffer)) {
    rawBuffer = buffer.buffer;
    baseOffset = buffer.byteOffset;
    byteLength = buffer.byteLength;
  } else {
    throw new ErrorCtor('expected an ArrayBuffer or TypedArray');
  }
  if (typeof fieldName === 'symbol') throw new ErrorCtor('set: expected field name');
  const name = StringCtor(fieldName);
  const field = MapPrototypeGet(layout.fieldMap, name);
  if (field === undefined) throw new ErrorCtor(`set: unknown field '${name}'`);
  if (byteLength < field.offset + field.size) {
    throw new ErrorCtor('set: buffer is too small for struct field');
  }
  const offset = baseOffset + field.offset;
  if (field.nested !== null) {
    let srcBuffer: ArrayBufferLike;
    let srcOffset: number;
    let srcLength: number;
    if (value instanceof ArrayBufferCtor) {
      srcBuffer = value;
      srcOffset = 0;
      srcLength = value.byteLength;
    } else if (ArrayBufferIsView(value)) {
      srcBuffer = value.buffer;
      srcOffset = value.byteOffset;
      srcLength = value.byteLength;
    } else {
      throw new ErrorCtor('expected an ArrayBuffer or TypedArray');
    }
    if (srcLength < field.size) {
      throw new ErrorCtor('set: nested struct buffer is too small');
    }
    new Uint8ArrayCtor(rawBuffer, offset, field.size).set(
      new Uint8ArrayCtor(srcBuffer, srcOffset, field.size),
    );
    return;
  }
  const view = cachedDataView(rawBuffer);
  switch (field.type) {
    case 'bool':
      view.setUint8(offset, value ? 1 : 0);
      return;
    case 'u8':
      view.setUint8(offset, toInt32(value));
      return;
    case 'i8':
      view.setInt8(offset, toInt32(value));
      return;
    case 'u16':
      view.setUint16(offset, toInt32(value), LITTLE_ENDIAN);
      return;
    case 'i16':
      view.setInt16(offset, toInt32(value), LITTLE_ENDIAN);
      return;
    case 'u32':
      view.setUint32(offset, toInt32(value), LITTLE_ENDIAN);
      return;
    case 'i32':
      view.setInt32(offset, toInt32(value), LITTLE_ENDIAN);
      return;
    case 'u64':
    case 'usize':
    case 'usizeBig':
      view.setBigUint64(offset, toBigUint64(value), LITTLE_ENDIAN);
      return;
    case 'i64':
    case 'isize':
    case 'isizeBig':
      view.setBigInt64(offset, toBigInt64(value), LITTLE_ENDIAN);
      return;
    case 'f32':
      view.setFloat32(offset, toFloat(value), LITTLE_ENDIAN);
      return;
    case 'f64':
      view.setFloat64(offset, toFloat(value), LITTLE_ENDIAN);
      return;
    case 'pointer':
    case 'ignoredPointer':
    case 'buffer':
      view.setBigUint64(offset, pointerFromValue(value), LITTLE_ENDIAN);
      return;
  }
}

/**
 * Build a by-value struct descriptor from field layout metadata.
 *
 * Fields may be declared as `[name, type]` tuples or as objects with explicit
 * `offset` and `size` metadata. Normal fields are naturally aligned by default.
 * Object fields with `type: 'bytes'` add explicit padding and require `size`.
 *
 * ```ts no_run
 * import { structType } from 'fino:ffi';
 *
 * const Point = structType([
 *   ['x', 'i32'],
 *   ['y', 'i32'],
 * ]);
 *
 * const point = Point.alloc();
 * Point.set(point, 'x', 12);
 * Point.set(point, 'y', -3);
 * ```
 */
export function structType(
  fields: readonly StructField[],
  options?: { size?: number; align?: number },
): StructType {
  if (!ArrayIsArray(fields)) {
    throw new ErrorCtor('structType: fields must be an array');
  }

  const compiledFields: CompiledField[] = [];
  const publicFields: StructFieldInfo[] = [];
  const descriptorFields: Array<{
    readonly offset: number;
    readonly size: number;
    readonly kind: 'value' | 'padding';
    readonly type: ScalarFieldType | StructType;
  }> = [];
  const fieldMap = new MapCtor<string, CompiledField>();

  let nextOffset = 0;
  let maxAlign = 1;

  for (let i = 0; i < fields.length; i++) {
    if (!ObjectHasOwn(fields, i)) {
      throw new ErrorCtor(`structType: field ${i} is missing`);
    }
    const raw = fields[i] as unknown;
    let name: string;
    let tyVal: unknown;
    let explicitOffset: number | undefined;
    let paddingSize: number | undefined;

    try {
      if (ArrayIsArray(raw)) {
        if (raw.length !== 2) {
          throw new ErrorCtor('tuple fields must be [name, type]');
        }
        if (!ObjectHasOwn(raw, 0)) {
          throw new ErrorCtor('tuple name must be a string');
        }
        if (!ObjectHasOwn(raw, 1)) {
          throw new ErrorCtor('tuple type is missing');
        }
        name = toStringStrict(raw[0], 'tuple name must be a string');
        tyVal = raw[1];
      } else if (typeof raw === 'object' && raw !== null) {
        const parsedName = getStringProp(raw, 'name');
        if (parsedName === undefined) {
          throw new ErrorCtor('object field requires name');
        }
        if (!ObjectHasOwn(raw, 'type')) {
          throw new ErrorCtor('missing property type');
        }
        name = parsedName;
        tyVal = (raw as Record<string, unknown>).type;
        explicitOffset = getUsizeProp(raw, 'offset');
        paddingSize = getUsizeProp(raw, 'size');
      } else {
        throw new ErrorCtor('field must be a tuple or object');
      }

      let kind: 'value' | 'padding';
      let size: number;
      let align: number;
      let type: ScalarFieldType | StructType;
      let nested: CompiledLayout | null = null;

      if (tyVal === 'bytes') {
        if (paddingSize === undefined) {
          throw new ErrorCtor("'bytes' padding requires size");
        }
        kind = 'padding';
        size = paddingSize;
        align = 1;
        type = 'u8';
      } else if (typeof tyVal === 'object' && tyVal !== null) {
        const nestedLayout = WeakMapPrototypeGet(structLayouts, tyVal);
        if (nestedLayout !== undefined) {
          kind = 'value';
          size = nestedLayout.size;
          align = nestedLayout.align;
          type = tyVal as StructType;
          nested = nestedLayout;
        } else {
          const typeName = toStringStrict(tyVal, 'expected a string type name');
          const scalar = scalarLayout(typeName);
          if (typeName === 'void') {
            throw new ErrorCtor("'void' cannot be used as a struct field");
          }
          if (scalar === null) {
            throw new ErrorCtor(`Unknown FFI type: '${typeName}'`);
          }
          kind = 'value';
          size = scalar.size;
          align = scalar.align;
          type = typeName as ScalarFieldType;
        }
      } else {
        const typeName = toStringStrict(tyVal, 'expected a string type name');
        if (typeName === 'void') {
          throw new ErrorCtor("'void' cannot be used as a struct field");
        }
        const scalar = scalarLayout(typeName);
        if (scalar === null) {
          throw new ErrorCtor(`Unknown FFI type: '${typeName}'`);
        }
        kind = 'value';
        size = scalar.size;
        align = scalar.align;
        type = typeName as ScalarFieldType;
      }

      const offset = explicitOffset ?? alignTo(nextOffset, align);
      if (offset < nextOffset) {
        throw new ErrorCtor('explicit offset overlaps a previous field');
      }
      nextOffset = offset + size;
      if (align > maxAlign) maxAlign = align;

      const compiled: CompiledField = {
        name,
        kind,
        type,
        nested,
        offset,
        size,
        align,
      };
      defineIndex(compiledFields, i, compiled);
      defineIndex(publicFields, i, { name, offset, size });
      defineIndex(descriptorFields, i, ObjectFreeze({ offset, size, kind, type }));
      if (!MapPrototypeHas(fieldMap, name)) {
        MapPrototypeSet(fieldMap, name, compiled);
      }
    } catch (error) {
      const msg = error instanceof ErrorCtor ? error.message : StringCtor(error);
      throw new ErrorCtor(`structType: field ${i}: ${msg}`);
    }
  }

  let sizeOverride: number | undefined;
  let alignOverride: number | undefined;
  if (options !== undefined && options !== null) {
    if (typeof options !== 'object') {
      throw new ErrorCtor('structType: opts must be an object');
    }
    try {
      sizeOverride = getUsizeProp(options, 'size');
      alignOverride = getUsizeProp(options, 'align');
    } catch (error) {
      const msg = error instanceof ErrorCtor ? error.message : StringCtor(error);
      throw new ErrorCtor(`structType: ${msg}`);
    }
  }

  const align = alignOverride ?? maxAlign;
  let size = alignTo(nextOffset, align);
  if (sizeOverride !== undefined) {
    if (sizeOverride < nextOffset) {
      throw new ErrorCtor('structType: opts.size is smaller than the last field');
    }
    size = sizeOverride;
  }

  const layout: CompiledLayout = {
    size,
    align,
    fields: compiledFields,
    fieldMap,
  };

  const structObj: StructType = {
    size,
    align,
    fields: publicFields,
    alloc: structAlloc,
    get: structGet,
    set: structSet,
    offsetOf: structOffsetOf,
  };

  const descriptor = ObjectFreeze({
    size,
    fields: ObjectFreeze(descriptorFields),
  });
  const propDescriptor = ObjectCreate(null) as PropertyDescriptor;
  propDescriptor.value = descriptor;
  propDescriptor.enumerable = false;
  propDescriptor.writable = false;
  propDescriptor.configurable = false;
  ObjectDefineProperty(structObj, STRUCT_LAYOUT_KEY, propDescriptor);

  WeakMapPrototypeSet(structLayouts, structObj, layout);
  return structObj;
}
