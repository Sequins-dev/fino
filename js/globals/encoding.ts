/**
 * TextEncoder / TextDecoder / TextEncoderStream / TextDecoderStream, base64,
 * DOMException, and structuredClone globals.
 *
 * This module implements the encoding and cloning web globals installed on
 * `globalThis` at startup: `TextEncoder`, `TextDecoder`, `TextEncoderStream`,
 * and `TextDecoderStream` for text/byte conversion and streaming transforms,
 * `btoa` and `atob` for base64, `DOMException` and `QuotaExceededError` for
 * platform-style errors, and `structuredClone` for deep copies and transfers.
 * No import is required to use any of them.
 *
 * ## Encoding support
 *
 * `TextEncoder` and `TextEncoderStream` always encode to UTF-8 (`encoding` is
 * `"utf-8"`), replacing lone surrogates with U+FFFD. `TextEncoderStream` holds
 * a trailing leading surrogate across chunk boundaries so astral characters
 * split across chunks reassemble cleanly.
 *
 * `TextDecoder` and `TextDecoderStream` implement the full WHATWG Encoding
 * Standard label table and decoder set: UTF-8, UTF-16LE, UTF-16BE,
 * `x-user-defined`, all 28 single-byte legacy encodings, and the CJK legacy
 * decoders (`gbk`, `gb18030`, `big5`, `euc-jp`, `iso-2022-jp`, `shift_jis`,
 * `euc-kr`). Labels for `replacement` are recognized internally and rejected
 * with `RangeError` by `TextDecoder` and `TextDecoderStream` per Encoding
 * §§7.2 and 7.6. Compact delta/RLE index tables live in `internal:encoding/*`
 * and decode lazily on first use.
 *
 * In non-fatal mode (default), invalid byte sequences emit U+FFFD; with
 * `fatal: true`, they throw `TypeError` and reset streaming state (including
 * BOM tracking). Leading BOM stripping applies to UTF-8 and UTF-16 unless
 * `ignoreBOM: true`.
 *
 * ## structuredClone
 *
 * `structuredClone()` deep-copies a value using V8's native structured
 * serialization — the same machinery realm messaging uses — and falls back to
 * a JS clone pass for host objects (`Blob`, `File`, `CryptoKey`,
 * `DOMException`), null-prototype objects, custom error names, and transferable
 * `MessagePort` / Web Streams objects.
 *
 * ## Example
 *
 * ```ts no_run
 * const bytes = new TextEncoder().encode('hello');
 * const text = new TextDecoder().decode(bytes); // "hello"
 *
 * const decoded = ReadableStream.from([bytes]).pipeThrough(new TextDecoderStream());
 *
 * const b64 = btoa('hi');  // "aGk="
 * const raw = atob(b64);   // "hi"
 *
 * const copy = structuredClone({ nested: new Map([['x', 1]]) });
 * ```
 *
 * Useful references:
 * - WHATWG Encoding Standard: https://encoding.spec.whatwg.org/
 * - WHATWG HTML Standard (base64 & structuredClone): https://html.spec.whatwg.org/multipage/structured-data.html
 * - WHATWG Streams Standard (transferable streams): https://streams.spec.whatwg.org/
 * - WHATWG WebIDL Standard (DOMException & interfaces): https://webidl.spec.whatwg.org/#idl-DOMException
 */
import {
  serialize as _serialize,
  deserialize as _deserialize,
  detachArrayBuffer as _detachArrayBuffer,
} from 'internal:serializer';
import { encodeUtf8, encodeUtf8Into } from 'internal:encoding';
import { type EncodingName, getEncoding } from 'internal:encoding/labels';
import { type EncodingDecoder, createDecoder } from 'internal:encoding/decoders';
import { patchWebIdlInterface } from 'internal:globals/webidl';

const _EMPTY_BYTES = new Uint8Array(0);

/** WebIDL `ToString` conversion (throws `TypeError` on Symbols). */
function _toWebIdlString(value: unknown): string {
  return `${value}`;
}

type StreamConstructors = {
  ReadableStream: typeof globalThis.ReadableStream;
  WritableStream: typeof globalThis.WritableStream;
  TransformStream: typeof globalThis.TransformStream;
};
let _streamCtors: StreamConstructors | null = null;

/**
 * Register the pristine WHATWG Streams constructors at bootstrap time without
 * creating a circular import between `encoding.ts` and `webstreams.ts`.
 *
 * @internal
 */
export function _registerStreamConstructors(ctors: StreamConstructors): void {
  _streamCtors = ctors;
}

function _getStreamCtors(): StreamConstructors {
  if (_streamCtors !== null) return _streamCtors;
  return {
    ReadableStream: globalThis.ReadableStream,
    WritableStream: globalThis.WritableStream,
    TransformStream: globalThis.TransformStream,
  };
}

// ---------------------------------------------------------------------------
// Base64 — btoa / atob
// ---------------------------------------------------------------------------
/**
 * Encode a Latin-1 binary string to base64 (web `btoa`).
 *
 * Each character of the input is treated as one byte, so the input must be a
 * "binary string" whose character codes are all in [0, 255]. Throws a
 * `DOMException` named `InvalidCharacterError` if any character code is
 * greater than 255 — encode real text to
 * UTF-8 bytes with `TextEncoder` first if it may contain non-Latin-1
 * characters. The output is standard base64 with `=` padding.
 *
 * ```ts no_run
 * btoa('hi'); // "aGk="
 *
 * // For bytes or UTF-8 text, prefer fino:bytes, which skips the binary string:
 * import { encodeBase64 } from 'fino:bytes';
 * encodeBase64('héllo'); // "aMOpbGxv"
 * ```
 */
export function btoa(data: string): string {
  const str = String(data);
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) > 255) {
      throw new DOMException(
        'btoa: The string to be encoded contains characters outside of the Latin1 range.',
        'InvalidCharacterError',
      );
    }
  }
  const bytes = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) bytes[i] = str.charCodeAt(i);
  return bytes.toBase64();
}

/**
 * Decode a base64 string to a Latin-1 binary string (web `atob`).
 *
 * Each character of the result holds one decoded byte. ASCII whitespace
 * (space, tab, LF, CR, FF) in the input is ignored, and missing `=` padding
 * is accepted for valid 2- and 3-character remainders. Throws a
 * `DOMException` named `InvalidCharacterError` on any other malformed input: characters outside the base64 alphabet,
 * misplaced padding, or a whitespace-stripped length of `% 4 == 1` (which no
 * padding can make valid).
 *
 * ```ts no_run
 * atob('aGk='); // "hi"
 * atob('aGk');  // "hi" — missing padding accepted
 *
 * // To recover bytes, prefer fino:bytes:
 * import { decodeBase64 } from 'fino:bytes';
 * decodeBase64('aGk='); // Uint8Array [104, 105]
 * ```
 */
export function atob(encodedData: string): string {
  // The engine's lenient decoder implements the WHATWG forgiving-base64
  // algorithm: ASCII whitespace is skipped and padding is optional.
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.fromBase64(String(encodedData));
  } catch {
    throw new DOMException(
      'atob: The string to be decoded is not correctly encoded.',
      'InvalidCharacterError',
    );
  }
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000) as unknown as number[]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Host-object clone / transfer helper registrations (avoids circular imports)
// ---------------------------------------------------------------------------
type BlobCloneHelper = {
  getBlobBytes: (b: object) => Uint8Array;
  BlobCtor: new (
    parts: Iterable<unknown>,
    opts?: {
      type?: string;
    },
  ) => object;
  FileCtor: new (
    parts: Iterable<unknown>,
    name: string,
    opts?: {
      type?: string;
      lastModified?: number;
    },
  ) => object;
  isBlob: (v: object) => boolean;
  isFile: (v: object) => boolean;
  getName: (v: object) => string;
  getLastModified: (v: object) => number;
};
let _blobCloneHelper: BlobCloneHelper | null = null;

/**
 * Register Blob/File clone helpers without creating an import cycle.
 *
 * blob.ts calls this after defining Blob and File. structuredClone() then uses
 * the helper to synchronously clone Blob and File instances by byte-copying
 * their internal storage.
 *
 * ```ts no_run
 * _registerBlobCloneHelper({
 *   getBlobBytes: () => new Uint8Array(),
 *   BlobCtor: Blob as any,
 *   FileCtor: File as any,
 *   isBlob: () => false,
 *   isFile: () => false,
 *   getName: () => '',
 *   getLastModified: () => 0,
 * });
 * ```
 *
 * @internal
 */
export function _registerBlobCloneHelper(helper: BlobCloneHelper): void {
  _blobCloneHelper = helper;
}

type CryptoKeyCloneHelper = {
  isCryptoKey: (v: object) => boolean;
  cloneCryptoKey: (v: object) => object;
};
let _cryptoKeyCloneHelper: CryptoKeyCloneHelper | null = null;

/**
 * Register CryptoKey clone helpers without importing crypto.ts from this
 * module. CryptoKey material stays encapsulated in the crypto module;
 * structuredClone() only calls `isCryptoKey` to detect keys and
 * `cloneCryptoKey` to copy one.
 *
 * ```ts no_run
 * _registerCryptoKeyCloneHelper({
 *   isCryptoKey: (v) => v instanceof CryptoKey,
 *   cloneCryptoKey: (v) => cloneKeyInternals(v),
 * });
 * ```
 *
 * @internal
 */
export function _registerCryptoKeyCloneHelper(helper: CryptoKeyCloneHelper): void {
  _cryptoKeyCloneHelper = helper;
}

type MessagePortTransferHelper = {
  isMessagePort: (v: object) => boolean;
  isMessageChannel: (v: object) => boolean;
  canTransferMessagePort: (port: object) => boolean;
  transferMessagePort: (port: object) => object;
  createMessageChannel: () => { port1: object; port2: object };
  postMessage: (port: object, message: unknown) => void;
  setOnMessage: (port: object, handler: ((data: unknown) => void) | null) => void;
  setOnMessageError: (port: object, handler: (() => void) | null) => void;
  closePort: (port: object) => void;
};
let _messagePortTransferHelper: MessagePortTransferHelper | null = null;

/**
 * Register MessagePort transfer and cross-realm stream transport helpers
 * without importing messaging.ts from this module.
 *
 * @internal
 */
export function _registerMessagePortTransferHelper(helper: MessagePortTransferHelper): void {
  _messagePortTransferHelper = helper;
}

const _DOM_EXCEPTION_CODES: Record<string, number> = {
  IndexSizeError: 1,
  DOMStringSizeError: 2,
  HierarchyRequestError: 3,
  WrongDocumentError: 4,
  InvalidCharacterError: 5,
  NoDataAllowedError: 6,
  NoModificationAllowedError: 7,
  NotFoundError: 8,
  NotSupportedError: 9,
  InUseAttributeError: 10,
  InvalidStateError: 11,
  SyntaxError: 12,
  InvalidModificationError: 13,
  NamespaceError: 14,
  InvalidAccessError: 15,
  ValidationError: 16,
  TypeMismatchError: 17,
  SecurityError: 18,
  NetworkError: 19,
  AbortError: 20,
  URLMismatchError: 21,
  QuotaExceededError: 22,
  TimeoutError: 23,
  InvalidNodeTypeError: 24,
  DataCloneError: 25,
};

/**
 * Web DOMException class used by platform APIs and structuredClone errors.
 *
 * The `name`, `message`, and legacy numeric `code` properties follow the DOM
 * standard names used by browsers. Unknown names receive code 0. The legacy
 * `INDEX_SIZE_ERR`-style numeric constants are defined on both the
 * constructor and the prototype, matching the WebIDL surface.
 *
 * Fino's own APIs throw plain `Error` subclasses; this class exists for
 * web-platform compatibility — primarily `structuredClone()`'s
 * `DataCloneError` — and for userland code that expects the global.
 *
 * ```ts no_run
 * try {
 *   structuredClone(() => {});
 * } catch (err) {
 *   if (err instanceof DOMException && err.name === 'DataCloneError') {
 *     console.log(err.code); // 25
 *   }
 * }
 * ```
 */
export class DOMException extends Error {
  #name: string;
  /**
   * Create a DOMException with a message and a standard error name.
   *
   * Both arguments are string-coerced. `name` defaults to `'Error'` and
   * selects the legacy `code` value when it matches one of the DOM standard
   * error names.
   *
   * ```ts no_run
   * const err = new DOMException('operation was aborted', 'AbortError');
   * ```
   */
  constructor(message = '', name = 'Error') {
    super(String(message));
    this.#name = String(name);
  }
  /**
   * Standard error name supplied at construction, such as `'AbortError'` or
   * `'DataCloneError'`.
   */
  get name() {
    return this.#name;
  }
  /**
   * Legacy numeric code matching `name`, or 0 for names without one.
   *
   * ```ts no_run
   * new DOMException('', 'AbortError').code; // 20
   * new DOMException('', 'SomethingElse').code; // 0
   * ```
   */
  get code() {
    return _DOM_EXCEPTION_CODES[this.#name] ?? 0;
  }
}

/**
 * Web quota exceeded error.
 *
 * Some web APIs throw this specialized DOMException subclass so tests and
 * userland code can check the constructor as well as the `QuotaExceededError`
 * name and legacy code.
 *
 * ```ts no_run
 * throw new QuotaExceededError('storage quota exceeded');
 * ```
 */
export class QuotaExceededError extends DOMException {
  /** Amount the failed operation asked for, or `null` when unknown. */
  readonly requested: number | null;
  /** Quota limit that was exceeded, or `null` when unknown. */
  readonly quota: number | null;
  /**
   * Create a quota exceeded error.
   *
   * `requested` and `quota` default to `null`, matching APIs that expose no
   * numeric quota details.
   *
   * ```ts no_run
   * const err = new QuotaExceededError('too much data', { requested: null, quota: null });
   * ```
   */
  constructor(
    message = '',
    options: {
      requested?: number | null;
      quota?: number | null;
    } = {},
  ) {
    super(message, 'QuotaExceededError');
    this.requested = options.requested ?? null;
    this.quota = options.quota ?? null;
  }
}

const _DOM_EXCEPTION_LEGACY_CONSTANTS: Record<string, number> = {
  INDEX_SIZE_ERR: 1,
  DOMSTRING_SIZE_ERR: 2,
  HIERARCHY_REQUEST_ERR: 3,
  WRONG_DOCUMENT_ERR: 4,
  INVALID_CHARACTER_ERR: 5,
  NO_DATA_ALLOWED_ERR: 6,
  NO_MODIFICATION_ALLOWED_ERR: 7,
  NOT_FOUND_ERR: 8,
  NOT_SUPPORTED_ERR: 9,
  INUSE_ATTRIBUTE_ERR: 10,
  INVALID_STATE_ERR: 11,
  SYNTAX_ERR: 12,
  INVALID_MODIFICATION_ERR: 13,
  NAMESPACE_ERR: 14,
  INVALID_ACCESS_ERR: 15,
  VALIDATION_ERR: 16,
  TYPE_MISMATCH_ERR: 17,
  SECURITY_ERR: 18,
  NETWORK_ERR: 19,
  ABORT_ERR: 20,
  URL_MISMATCH_ERR: 21,
  QUOTA_EXCEEDED_ERR: 22,
  TIMEOUT_ERR: 23,
  INVALID_NODE_TYPE_ERR: 24,
  DATA_CLONE_ERR: 25,
};
for (const [name, value] of Object.entries(_DOM_EXCEPTION_LEGACY_CONSTANTS)) {
  Object.defineProperty(DOMException, name, {
    value,
    enumerable: true,
    configurable: true,
    writable: false,
  });
  Object.defineProperty(DOMException.prototype, name, {
    enumerable: true,
    configurable: true,
    get() {
      if (!(this instanceof DOMException)) {
        throw new TypeError('DOMException legacy constant getter called on incompatible receiver');
      }
      return value;
    },
  });
}

patchWebIdlInterface(DOMException, {
  tag: 'DOMException',
  constructorLength: 0,
  enumerablePrototypeMembers: ['name', 'code'],
});

function _dataCloneError(message: string): DOMException {
  return new DOMException(message, 'DataCloneError');
}

// ---------------------------------------------------------------------------
// structuredClone (HTML §§2.7.3–2.7.4 & Streams §§3.9, 4.2.5, 5.2.5, 6.2.5)
// ---------------------------------------------------------------------------
const _fnBind = Function.prototype.bind;
const _fnCall = Function.prototype.call;
const _uncurry = _fnBind.bind(_fnCall) as <F extends (this: never, ...args: never[]) => unknown>(
  fn: F,
) => F extends (this: infer T, ...args: infer A) => infer R ? (self: T, ...args: A) => R : never;
const _objectCreate = Object.create;
const _objectDefineProperty = Object.defineProperty;
const _objectGetPrototypeOf = Object.getPrototypeOf;
const _objectHasOwn = Object.hasOwn;
const _objectKeys = Object.keys;
const _objectProto = Object.prototype;
const _arrayIsArray = Array.isArray;
const _arraySlice = _uncurry(Array.prototype.slice) as <T>(
  arr: readonly T[],
  start?: number,
  end?: number,
) => T[];
const _bigIntValueOf = _uncurry(BigInt.prototype.valueOf) as (v: unknown) => bigint;
const _weakMapCtor = WeakMap;
const _weakMapHas = _uncurry(WeakMap.prototype.has) as <K extends WeakKey>(
  map: WeakMap<K, unknown>,
  key: K,
) => boolean;
const _weakMapGet = _uncurry(WeakMap.prototype.get) as <K extends WeakKey, V>(
  map: WeakMap<K, V>,
  key: K,
) => V | undefined;
const _weakMapSet = _uncurry(WeakMap.prototype.set) as <K extends WeakKey, V>(
  map: WeakMap<K, V>,
  key: K,
  value: V,
) => WeakMap<K, V>;
const _weakSetCtor = WeakSet;
const _weakSetHas = _uncurry(WeakSet.prototype.has) as <K extends WeakKey>(
  set: WeakSet<K>,
  key: K,
) => boolean;
const _weakSetAdd = _uncurry(WeakSet.prototype.add) as <K extends WeakKey>(
  set: WeakSet<K>,
  key: K,
) => WeakSet<K>;
const _setCtor = Set;
const _setHas = _uncurry(Set.prototype.has) as <T>(set: Set<T>, value: T) => boolean;
const _setAdd = _uncurry(Set.prototype.add) as <T>(set: Set<T>, value: T) => Set<T>;
const _setForEach = _uncurry(Set.prototype.forEach) as <T>(
  set: Set<T>,
  fn: (value: T) => void,
) => void;
const _mapCtor = Map;
const _mapSet = _uncurry(Map.prototype.set) as <K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
) => Map<K, V>;
const _mapForEach = _uncurry(Map.prototype.forEach) as <K, V>(
  map: Map<K, V>,
  fn: (value: V, key: K) => void,
) => void;
const _arrayBufferDetachedGetter = Object.getOwnPropertyDescriptor(
  ArrayBuffer.prototype,
  'detached',
)?.get;
const _arrayBufferResizableGetter = Object.getOwnPropertyDescriptor(
  ArrayBuffer.prototype,
  'resizable',
)?.get;
const _arrayBufferMaxByteLengthGetter = Object.getOwnPropertyDescriptor(
  ArrayBuffer.prototype,
  'maxByteLength',
)?.get;

const _BUILTIN_ERROR_CTORS: Record<string, ErrorConstructor> = {
  Error,
  EvalError,
  RangeError,
  ReferenceError,
  SyntaxError,
  TypeError,
  URIError,
};

const _BUILTIN_ERROR_CTOR_SET = new _setCtor<Function>([
  Error,
  EvalError,
  RangeError,
  ReferenceError,
  SyntaxError,
  TypeError,
  URIError,
]);

function _isArrayBufferDetached(buf: ArrayBuffer): boolean {
  if (_arrayBufferDetachedGetter !== undefined) {
    return Boolean(_fnCall.call(_arrayBufferDetachedGetter, buf));
  }
  return false;
}

function _isBigIntObject(value: object): boolean {
  try {
    _bigIntValueOf(value);
    return true;
  } catch {
    return false;
  }
}

function _defineDataProp(target: object, key: PropertyKey, value: unknown): void {
  const desc = _objectCreate(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  _objectDefineProperty(target, key, desc);
}

// Non-serializable platform object constructor names resolved once on demand.
const _NON_CLONEABLE_GLOBAL_NAMES = [
  'URL',
  'URLSearchParams',
  'URLPattern',
  'Event',
  'EventTarget',
  'AbortController',
  'AbortSignal',
  'Headers',
  'Request',
  'Response',
  'FormData',
  'CompressionStream',
  'DecompressionStream',
  'FileList',
  'FileReader',
  'BroadcastChannel',
  'WebSocket',
  'EventSource',
  'WebTransport',
  'WebTransportDatagramDuplexStream',
  'Performance',
  'ReadableStreamDefaultController',
  'ReadableByteStreamController',
  'ReadableStreamBYOBRequest',
  'ReadableStreamDefaultReader',
  'ReadableStreamBYOBReader',
  'WritableStreamDefaultController',
  'WritableStreamDefaultWriter',
  'TransformStreamDefaultController',
] as const;

let _nonCloneableCtors: Function[] | null = null;
function _getNonCloneableCtors(): Function[] {
  if (_nonCloneableCtors === null) {
    const ctors: Function[] = [];
    const g = globalThis as Record<string, unknown>;
    for (let i = 0; i < _NON_CLONEABLE_GLOBAL_NAMES.length; i++) {
      const ctor = g[_NON_CLONEABLE_GLOBAL_NAMES[i]!];
      if (typeof ctor === 'function') _defineDataProp(ctors, ctors.length, ctor);
    }
    _nonCloneableCtors = ctors;
  }
  return _nonCloneableCtors;
}

function _isNonCloneablePlatformObject(value: object): boolean {
  const streams = _streamCtors;
  if (
    (streams !== null &&
      (value instanceof streams.ReadableStream ||
        value instanceof streams.WritableStream ||
        value instanceof streams.TransformStream)) ||
    value instanceof TextEncoder ||
    value instanceof TextDecoder ||
    value instanceof TextEncoderStream ||
    value instanceof TextDecoderStream ||
    value instanceof Promise
  ) {
    return true;
  }
  if (_messagePortTransferHelper?.isMessagePort(value)) return true;
  if (_messagePortTransferHelper?.isMessageChannel(value)) return true;
  const ctors = _getNonCloneableCtors();
  for (let i = 0; i < ctors.length; i++) {
    if (value instanceof (ctors[i] as new (...args: unknown[]) => unknown)) {
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// WHATWG Streams cross-realm transform transfer helpers (Streams §3.9)
// ---------------------------------------------------------------------------
interface _StreamTransferMessage {
  type: 'chunk' | 'close' | 'error' | 'pull';
  value: unknown;
}

function _setUpCrossRealmTransformWritable(
  port: object,
  helper: MessagePortTransferHelper,
): WritableStream {
  let backpressureResolve: (() => void) | null = null;
  let backpressurePromise: Promise<void> = new Promise<void>((resolve) => {
    backpressureResolve = resolve;
  });
  let writableController: WritableStreamDefaultController | null = null;
  let closedOrErrored = false;
  let errorReason: unknown;

  const relieveBackpressure = (): void => {
    const resolve = backpressureResolve;
    backpressureResolve = null;
    if (resolve !== null) resolve();
  };

  helper.setOnMessage(port, (rawData: unknown) => {
    const msg = rawData as _StreamTransferMessage | null | undefined;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'pull') {
      relieveBackpressure();
    } else if (msg.type === 'error') {
      closedOrErrored = true;
      errorReason = msg.value;
      writableController?.error(msg.value);
      relieveBackpressure();
      helper.closePort(port);
    }
  });

  helper.setOnMessageError(port, () => {
    closedOrErrored = true;
    const err = _dataCloneError('Failed to deserialize transferred stream message');
    errorReason = err;
    try {
      helper.postMessage(port, { type: 'error', value: err });
    } catch {
      // ignore
    }
    helper.closePort(port);
    writableController?.error(err);
    relieveBackpressure();
  });

  const { WritableStream: WritableStreamCtor } = _getStreamCtors();
  return new WritableStreamCtor(
    {
      start(controller) {
        writableController = controller;
      },
      async write(chunk, controller) {
        await backpressurePromise;
        if (closedOrErrored) throw errorReason;
        backpressurePromise = new Promise<void>((resolve) => {
          backpressureResolve = resolve;
        });
        try {
          helper.postMessage(port, { type: 'chunk', value: chunk });
        } catch (err) {
          closedOrErrored = true;
          errorReason = err;
          try {
            helper.postMessage(port, { type: 'error', value: err });
          } catch {
            // If `err` itself cannot be cloned, send a plain DataCloneError.
            try {
              helper.postMessage(port, {
                type: 'error',
                value: _dataCloneError('Failed to serialize stream chunk'),
              });
            } catch {
              // ignore
            }
          }
          helper.closePort(port);
          controller.error(err);
          throw err;
        }
      },
      async close() {
        await backpressurePromise;
        if (closedOrErrored) throw errorReason;
        closedOrErrored = true;
        helper.postMessage(port, { type: 'close', value: undefined });
        helper.closePort(port);
      },
      abort(reason) {
        if (closedOrErrored) return;
        closedOrErrored = true;
        try {
          helper.postMessage(port, { type: 'error', value: reason });
        } catch {
          try {
            helper.postMessage(port, {
              type: 'error',
              value: _dataCloneError('Failed to serialize stream abort reason'),
            });
          } catch {
            // ignore
          }
        }
        helper.closePort(port);
      },
    },
    { highWaterMark: 1 },
  );
}

function _setUpCrossRealmTransformReadable(
  port: object,
  helper: MessagePortTransferHelper,
): ReadableStream {
  let readableController: ReadableStreamDefaultController | null = null;
  let finished = false;

  const { ReadableStream: ReadableStreamCtor } = _getStreamCtors();
  return new ReadableStreamCtor(
    {
      start(controller) {
        readableController = controller;
        helper.setOnMessage(port, (rawData: unknown) => {
          if (finished) return;
          const msg = rawData as _StreamTransferMessage | null | undefined;
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'chunk') {
            readableController?.enqueue(msg.value);
          } else if (msg.type === 'close') {
            finished = true;
            readableController?.close();
            helper.closePort(port);
          } else if (msg.type === 'error') {
            finished = true;
            readableController?.error(msg.value);
            helper.closePort(port);
          }
        });
        helper.setOnMessageError(port, () => {
          if (finished) return;
          finished = true;
          const err = _dataCloneError('Failed to deserialize transferred stream chunk');
          try {
            helper.postMessage(port, { type: 'error', value: err });
          } catch {
            // ignore
          }
          helper.closePort(port);
          readableController?.error(err);
        });
      },
      pull() {
        if (finished) return;
        helper.postMessage(port, { type: 'pull', value: undefined });
      },
      cancel(reason) {
        if (finished) return;
        finished = true;
        try {
          helper.postMessage(port, { type: 'error', value: reason });
        } catch {
          try {
            helper.postMessage(port, {
              type: 'error',
              value: _dataCloneError('Failed to serialize stream cancel reason'),
            });
          } catch {
            // ignore
          }
        }
        helper.closePort(port);
      },
    },
    { highWaterMark: 0 },
  );
}

function _transferReadableStream(
  rs: ReadableStream,
  helper: MessagePortTransferHelper,
): ReadableStream {
  const { port1, port2 } = helper.createMessageChannel();
  const writable = _setUpCrossRealmTransformWritable(port1, helper);
  rs.pipeTo(writable).catch(() => {});
  return _setUpCrossRealmTransformReadable(port2, helper);
}

function _transferWritableStream(
  ws: WritableStream,
  helper: MessagePortTransferHelper,
): WritableStream {
  const { port1, port2 } = helper.createMessageChannel();
  const readable = _setUpCrossRealmTransformReadable(port1, helper);
  readable.pipeTo(ws).catch(() => {});
  return _setUpCrossRealmTransformWritable(port2, helper);
}

function _transferTransformStream(
  ts: TransformStream,
  helper: MessagePortTransferHelper,
): TransformStream {
  const transferredReadable = _transferReadableStream(ts.readable, helper);
  const transferredWritable = _transferWritableStream(ts.writable, helper);
  const { TransformStream: TransformStreamCtor } = _getStreamCtors();
  const transferred = _objectCreate(TransformStreamCtor.prototype) as TransformStream;
  const readableDesc = _objectCreate(null) as PropertyDescriptor;
  readableDesc.get = () => transferredReadable;
  readableDesc.enumerable = true;
  readableDesc.configurable = true;
  _objectDefineProperty(transferred, 'readable', readableDesc);
  const writableDesc = _objectCreate(null) as PropertyDescriptor;
  writableDesc.get = () => transferredWritable;
  writableDesc.enumerable = true;
  writableDesc.configurable = true;
  _objectDefineProperty(transferred, 'writable', writableDesc);
  return transferred;
}

interface _ValidatedTransfers {
  arrayBuffers: ArrayBuffer[];
  objects: object[];
  objectSet: WeakSet<object> | null;
}

function _validateStructuredCloneTransferList(
  transferList: unknown,
  allowExtendedTransfers: boolean,
): _ValidatedTransfers {
  if (transferList === undefined) {
    return { arrayBuffers: [], objects: [], objectSet: null };
  }
  if (
    transferList === null ||
    (typeof transferList !== 'object' && typeof transferList !== 'function') ||
    typeof (transferList as Iterable<unknown>)[Symbol.iterator] !== 'function'
  ) {
    throw _dataCloneError('structuredClone: transfer must be an iterable list of transferables.');
  }
  const items = _arrayIsArray(transferList)
    ? transferList
    : Array.from(transferList as Iterable<unknown>);

  const seenTransfers = new _setCtor<object>();
  const arrayBuffers: ArrayBuffer[] = [];
  const objects: object[] = [];
  const transformStreams: TransformStream[] = [];
  const helper = _messagePortTransferHelper;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item === null || typeof item !== 'object') {
      throw _dataCloneError('structuredClone: transfer list contains a non-transferable value.');
    }
    if (_setHas(seenTransfers, item)) {
      throw _dataCloneError('structuredClone: duplicate value in transfer list.');
    }
    _setAdd(seenTransfers, item);

    if (item instanceof ArrayBuffer) {
      if (_isArrayBufferDetached(item)) {
        throw _dataCloneError('structuredClone: cannot transfer a detached ArrayBuffer.');
      }
      _defineDataProp(arrayBuffers, arrayBuffers.length, item);
      continue;
    }

    if (allowExtendedTransfers) {
      const streams = _getStreamCtors();
      if (helper !== null && helper.isMessagePort(item)) {
        if (!helper.canTransferMessagePort(item)) {
          throw _dataCloneError(
            'structuredClone: closed or detached MessagePort cannot be transferred.',
          );
        }
        _defineDataProp(objects, objects.length, item);
        continue;
      }
      if (item instanceof streams.ReadableStream) {
        if (item.locked) {
          throw _dataCloneError('structuredClone: locked ReadableStream cannot be transferred.');
        }
        if (helper === null) {
          throw _dataCloneError('structuredClone: stream transfer helper is not initialized.');
        }
        _defineDataProp(objects, objects.length, item);
        continue;
      }
      if (item instanceof streams.WritableStream) {
        if (item.locked) {
          throw _dataCloneError('structuredClone: locked WritableStream cannot be transferred.');
        }
        if (helper === null) {
          throw _dataCloneError('structuredClone: stream transfer helper is not initialized.');
        }
        _defineDataProp(objects, objects.length, item);
        continue;
      }
      if (item instanceof streams.TransformStream) {
        if (item.readable.locked || item.writable.locked) {
          throw _dataCloneError('structuredClone: locked TransformStream cannot be transferred.');
        }
        if (helper === null) {
          throw _dataCloneError('structuredClone: stream transfer helper is not initialized.');
        }
        _defineDataProp(transformStreams, transformStreams.length, item);
        _defineDataProp(objects, objects.length, item);
        continue;
      }
    }

    throw _dataCloneError('structuredClone: value in transfer list is not transferable.');
  }

  // Per Streams §6.2.5, transferring a TransformStream together with its own
  // readable or writable side (in either order) must fail with DataCloneError.
  for (let i = 0; i < transformStreams.length; i++) {
    const ts = transformStreams[i]!;
    if (_setHas(seenTransfers, ts.readable) || _setHas(seenTransfers, ts.writable)) {
      throw _dataCloneError(
        'structuredClone: cannot transfer a TransformStream together with its readable or writable stream.',
      );
    }
  }

  let objectSet: WeakSet<object> | null = null;
  if (objects.length > 0) {
    objectSet = new _weakSetCtor<object>();
    for (let i = 0; i < objects.length; i++) {
      _weakSetAdd(objectSet, objects[i]!);
    }
  }

  return { arrayBuffers, objects, objectSet };
}

/**
 * Deep-clone a value using the HTML structured clone algorithm.
 *
 * Fino routes ordinary JavaScript values through the runtime's V8
 * `ValueSerializer` / `ValueDeserializer` binding, the same native machinery
 * used by realm messaging. JS-defined platform objects (`Blob`, `File`,
 * `CryptoKey`, `DOMException`) and transferable objects (`MessagePort`,
 * `ReadableStream`, `WritableStream`, `TransformStream`) are handled through
 * Fino's structured-clone fallback and transfer helpers.
 *
 * ## structured-clone support matrix
 *
 * | Category | Global `structuredClone()` support |
 * | --- | --- |
 * | Primitives | `undefined`, `null`, boolean, number, string, and `bigint` clone by value. Symbols throw `DataCloneError`. |
 * | Objects & class instances | Plain objects, null-prototype objects, and userland class instances clone own enumerable string-keyed properties recursively (custom-prototype instances clone as plain objects with `Object.prototype` per HTML §2.7.3). |
 * | Arrays | Dense and sparse arrays clone recursively while preserving holes. |
 * | Dates and regexps | `Date` clones preserve time values. `RegExp` clones preserve source and flags, with `lastIndex` reset. |
 * | Wrapper objects | `Boolean`, `Number`, `String`, and `BigInt` (`Object(1n)`) wrapper objects clone with their primitive value. |
 * | Maps and sets | `Map` and `Set` clone entries recursively, including cyclic references. |
 * | Errors | `Error`, `AggregateError`, and `DOMException` clone their supported name/message/cause/error details without invoking custom constructors. |
 * | Non-serializable platform objects | `URL`, `URLSearchParams`, `Event`, `EventTarget`, `Headers`, `Request`, `Response`, `FormData`, `Promise`, `WeakMap`, `WeakSet`, and non-transferred `MessagePort`/stream values throw `DataCloneError`. |
 * | File API | `Blob` and `File` clone through Fino host-object helpers. |
 * | Crypto | `CryptoKey` clones through the WebCrypto module's key-material helper. |
 * | Binary data | `ArrayBuffer`, `SharedArrayBuffer`, typed arrays, `BigInt64Array`, `BigUint64Array`, and `DataView` clone with copied (or shared, for SAB) backing memory. |
 * | Cycles | Object, array, map, and set cycles are preserved in the cloned graph. |
 * | Transfers | `options.transfer` supports `ArrayBuffer`, `MessagePort`, `ReadableStream`, `WritableStream`, and `TransformStream` per HTML §2.7.4 and WHATWG Streams. |
 *
 * ```ts no_run
 * const original: any = { nested: new Map([['x', 1]]) };
 * original.self = original;
 * const copy = structuredClone(original);
 * copy.self === copy; // true
 *
 * // Transfer instead of copy — detaches the source buffer:
 * const buf = new ArrayBuffer(1024);
 * const moved = structuredClone(buf, { transfer: [buf] });
 * buf.byteLength; // 0
 * ```
 */
export function structuredClone<T>(
  value: T,
  options?: {
    transfer?: Transferable[];
  },
): T {
  if (options !== undefined && options !== null && typeof options !== 'object') {
    throw new TypeError('structuredClone: options must be an object.');
  }
  const rawTransfer =
    options !== undefined && options !== null
      ? (options as { transfer?: unknown }).transfer
      : undefined;
  const validated = _validateStructuredCloneTransferList(rawTransfer, true);
  const useFallback = _preflightStructuredClone(value, undefined, validated.objectSet);

  if (useFallback || validated.objects.length > 0) {
    let transferMap: WeakMap<object, unknown> | undefined;
    if (validated.objects.length > 0) {
      transferMap = new _weakMapCtor<object, unknown>();
      const helper = _messagePortTransferHelper!;
      const streams = _getStreamCtors();
      for (let i = 0; i < validated.objects.length; i++) {
        const obj = validated.objects[i]!;
        if (helper.isMessagePort(obj)) {
          _weakMapSet(transferMap, obj, helper.transferMessagePort(obj));
        } else if (obj instanceof streams.ReadableStream) {
          _weakMapSet(transferMap, obj, _transferReadableStream(obj, helper));
        } else if (obj instanceof streams.WritableStream) {
          _weakMapSet(transferMap, obj, _transferWritableStream(obj, helper));
        } else if (obj instanceof streams.TransformStream) {
          _weakMapSet(transferMap, obj, _transferTransformStream(obj, helper));
        }
      }
    }
    const seen = new _weakMapCtor<object, unknown>();
    let transferSet: Set<ArrayBuffer> | null = null;
    if (validated.arrayBuffers.length > 0) {
      transferSet = new _setCtor<ArrayBuffer>();
      for (let i = 0; i < validated.arrayBuffers.length; i++) {
        _setAdd(transferSet, validated.arrayBuffers[i]!);
      }
    }
    const clone = _clone(value, seen, transferSet, transferMap) as T;
    for (let i = 0; i < validated.arrayBuffers.length; i++) {
      _detachArrayBuffer(validated.arrayBuffers[i]!);
    }
    return clone;
  }

  try {
    const sabs: SharedArrayBuffer[] = [];
    const chunks = _serialize(value, validated.arrayBuffers, sabs);
    const main = chunks[0];
    if (!(main instanceof Uint8Array)) {
      throw new Error('structuredClone: serializer returned no payload');
    }
    return _deserialize(
      main,
      chunks.length > 1 ? _arraySlice(chunks, 1) : [],
      sabs.length > 0 ? sabs : undefined,
    ) as T;
  } catch (err) {
    throw _toDataCloneError(err, 'structuredClone: value cannot be cloned.');
  }
}

/**
 * Clone using Fino's JS host-object fallback, with an optional object
 * substitution map for internal message-transfer algorithms.
 *
 * The transfer map lets `MessagePort.postMessage()` replace transferred ports
 * inside the message graph synchronously while keeping validation atomic.
 *
 * @internal
 */
export function _structuredCloneWithTransferMap<T>(
  value: T,
  options?: {
    transfer?: ArrayBuffer[];
    transferMap?: WeakMap<object, unknown>;
  },
): T {
  const rawTransfer =
    options !== undefined && options !== null && _objectHasOwn(options, 'transfer')
      ? options.transfer
      : undefined;
  const transferMap =
    options !== undefined && options !== null && _objectHasOwn(options, 'transferMap')
      ? options.transferMap
      : undefined;
  const validated = _validateStructuredCloneTransferList(rawTransfer, false);
  let transferSet: Set<ArrayBuffer> | null = null;
  if (validated.arrayBuffers.length > 0) {
    transferSet = new _setCtor<ArrayBuffer>();
    for (let i = 0; i < validated.arrayBuffers.length; i++) {
      _setAdd(transferSet, validated.arrayBuffers[i]!);
    }
  }
  _preflightStructuredClone(value, transferMap, null);
  const seen = new _weakMapCtor<object, unknown>();
  const clone = _clone(value, seen, transferSet, transferMap) as T;
  for (let i = 0; i < validated.arrayBuffers.length; i++) {
    _detachArrayBuffer(validated.arrayBuffers[i]!);
  }
  return clone;
}

function _toDataCloneError(err: unknown, fallbackMessage: string): DOMException {
  if (err instanceof DOMException && err.name === 'DataCloneError') return err;
  const message = err instanceof Error && err.message ? err.message : fallbackMessage;
  return _dataCloneError(message);
}

function _preflightStructuredClone(
  value: unknown,
  transferMap: WeakMap<object, unknown> | undefined,
  transferObjectSet: WeakSet<object> | null,
): boolean {
  if (value === null) return false;
  const type = typeof value;
  if (type !== 'object') {
    if (type === 'symbol') {
      throw _dataCloneError('structuredClone: Symbol values cannot be cloned.');
    }
    if (type === 'function') {
      throw _dataCloneError('structuredClone: function values cannot be cloned.');
    }
    return false;
  }
  const seen = new _weakSetCtor<object>();
  return _preflightVisit(value as object, transferMap, transferObjectSet, seen);
}

function _preflightChild(
  value: unknown,
  transferMap: WeakMap<object, unknown> | undefined,
  transferObjectSet: WeakSet<object> | null,
  seen: WeakSet<object>,
): boolean {
  if (value === null) return false;
  const type = typeof value;
  if (type === 'object') {
    return _preflightVisit(value as object, transferMap, transferObjectSet, seen);
  }
  if (type === 'symbol') {
    throw _dataCloneError('structuredClone: Symbol values cannot be cloned.');
  }
  if (type === 'function') {
    throw _dataCloneError('structuredClone: function values cannot be cloned.');
  }
  return false;
}

function _preflightVisit(
  object: object,
  transferMap: WeakMap<object, unknown> | undefined,
  transferObjectSet: WeakSet<object> | null,
  seen: WeakSet<object>,
): boolean {
  if (_weakSetHas(seen, object)) return false;
  _weakSetAdd(seen, object);
  if (transferMap !== undefined && _weakMapHas(transferMap, object)) return true;
  if (transferObjectSet !== null && _weakSetHas(transferObjectSet, object)) return true;

  // Fast path for plain objects: skip all prototype-based instanceof checks.
  const proto = _objectGetPrototypeOf(object);
  if (proto === _objectProto) {
    let useFallback = false;
    const keys = _objectKeys(object);
    for (let i = 0; i < keys.length; i++) {
      if (
        _preflightChild(
          (object as Record<string, unknown>)[keys[i]!],
          transferMap,
          transferObjectSet,
          seen,
        )
      ) {
        useFallback = true;
      }
    }
    return useFallback;
  }

  // Fast path for Arrays: skip non-Array instanceof checks.
  if (_arrayIsArray(object)) {
    let useFallback = false;
    for (let i = 0; i < object.length; i++) {
      if (_objectHasOwn(object, i)) {
        if (_preflightChild(object[i], transferMap, transferObjectSet, seen)) {
          useFallback = true;
        }
      }
    }
    return useFallback;
  }

  if (object instanceof _weakMapCtor || object instanceof _weakSetCtor) {
    throw _dataCloneError('structuredClone: WeakMap/WeakSet values cannot be cloned.');
  }
  if (_cryptoKeyCloneHelper?.isCryptoKey(object)) return true;
  if (_blobCloneHelper?.isBlob(object)) return true;
  if (object instanceof DOMException) return true;
  if (_isNonCloneablePlatformObject(object)) {
    throw _dataCloneError('structuredClone: platform object cannot be cloned.');
  }
  if (
    object instanceof Date ||
    object instanceof RegExp ||
    object instanceof Boolean ||
    object instanceof Number ||
    object instanceof String ||
    _isBigIntObject(object)
  ) {
    return false;
  }
  if (object instanceof ArrayBuffer) {
    if (_isArrayBufferDetached(object)) {
      throw _dataCloneError('structuredClone: cannot clone a detached ArrayBuffer.');
    }
    return false;
  }
  if (typeof SharedArrayBuffer !== 'undefined' && object instanceof SharedArrayBuffer) {
    return false;
  }
  if (ArrayBuffer.isView(object)) {
    const buf = object.buffer;
    if (buf instanceof ArrayBuffer && _isArrayBufferDetached(buf)) {
      throw _dataCloneError('structuredClone: cannot clone a view backed by a detached buffer.');
    }
    // Check for out-of-bounds views on resizable ArrayBuffers (HTML §2.7.3).
    if (object instanceof DataView) {
      try {
        void object.byteLength;
      } catch {
        throw _dataCloneError('structuredClone: cannot clone an out-of-bounds DataView.');
      }
    }
    return false;
  }
  let useFallback = false;
  if (object instanceof _mapCtor) {
    _mapForEach(object, (item, key) => {
      if (_preflightChild(key, transferMap, transferObjectSet, seen)) useFallback = true;
      if (_preflightChild(item, transferMap, transferObjectSet, seen)) useFallback = true;
    });
    return useFallback;
  }
  if (object instanceof _setCtor) {
    _setForEach(object, (item) => {
      if (_preflightChild(item, transferMap, transferObjectSet, seen)) useFallback = true;
    });
    return useFallback;
  }
  if (object instanceof Error) {
    const ctor = (object as { constructor?: unknown }).constructor;
    if (object instanceof AggregateError) {
      return true;
    }
    // Check default error name from prototype without invoking constructor.
    const errProto = proto as { name?: unknown } | null;
    const defaultName =
      errProto !== null && typeof errProto.name === 'string' ? errProto.name : 'Error';
    if (
      typeof ctor !== 'function' ||
      !_setHas(_BUILTIN_ERROR_CTOR_SET, ctor) ||
      object.name !== defaultName
    ) {
      useFallback = true;
    }
    if ('cause' in object) {
      if (
        _preflightChild((object as { cause?: unknown }).cause, transferMap, transferObjectSet, seen)
      ) {
        useFallback = true;
      }
    }
    const errKeys = _objectKeys(object);
    for (let i = 0; i < errKeys.length; i++) {
      if (
        _preflightChild(
          (object as unknown as Record<string, unknown>)[errKeys[i]!],
          transferMap,
          transferObjectSet,
          seen,
        )
      ) {
        useFallback = true;
      }
    }
    return useFallback;
  }
  if (proto === null && object !== _objectProto) useFallback = true;
  // Per HTML §2.7.3 step 24, userland class instances and custom-prototype
  // objects are cloned as plain objects copying own enumerable string keys.
  const keys = _objectKeys(object);
  for (let i = 0; i < keys.length; i++) {
    if (
      _preflightChild(
        (object as Record<string, unknown>)[keys[i]!],
        transferMap,
        transferObjectSet,
        seen,
      )
    ) {
      useFallback = true;
    }
  }
  return useFallback;
}

function _cloneArrayBuffer(buf: ArrayBuffer): ArrayBuffer {
  if (_isArrayBufferDetached(buf)) {
    throw _dataCloneError('structuredClone: cannot clone a detached ArrayBuffer.');
  }
  const isResizable =
    _arrayBufferResizableGetter !== undefined &&
    Boolean(_fnCall.call(_arrayBufferResizableGetter, buf));
  if (isResizable && _arrayBufferMaxByteLengthGetter !== undefined) {
    const maxByteLength = Number(_fnCall.call(_arrayBufferMaxByteLengthGetter, buf));
    const copy = new ArrayBuffer(buf.byteLength, { maxByteLength });
    new Uint8Array(copy).set(new Uint8Array(buf));
    return copy;
  }
  return buf.slice(0);
}

function _selectErrorConstructor(err: Error): ErrorConstructor {
  const byName = _BUILTIN_ERROR_CTORS[err.name];
  if (byName !== undefined) return byName;
  if (err instanceof TypeError) return TypeError;
  if (err instanceof RangeError) return RangeError;
  if (err instanceof SyntaxError) return SyntaxError;
  if (err instanceof ReferenceError) return ReferenceError;
  if (err instanceof URIError) return URIError;
  if (err instanceof EvalError) return EvalError;
  return Error;
}

function _clone(
  value: unknown,
  seen: WeakMap<object, unknown>,
  transferSet: Set<ArrayBuffer> | null = null,
  transferMap?: WeakMap<object, unknown>,
): unknown {
  // Primitives
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
    if (typeof value === 'symbol') {
      throw _dataCloneError('structuredClone: Symbol values cannot be cloned.');
    }
    return value;
  }
  // Functions
  if (typeof value === 'function') {
    throw _dataCloneError('structuredClone: function values cannot be cloned.');
  }
  if (transferMap !== undefined && _weakMapHas(transferMap, value)) {
    return _weakMapGet(transferMap, value);
  }
  // Cycle check
  if (_weakMapHas(seen, value)) return _weakMapGet(seen, value);
  // Date
  if (value instanceof Date) {
    const clone = new Date(value.getTime());
    _weakMapSet(seen, value, clone);
    return clone;
  }
  // RegExp
  if (value instanceof RegExp) {
    const clone = new RegExp(value.source, value.flags);
    _weakMapSet(seen, value, clone);
    return clone;
  }
  // Boolean / Number / String / BigInt wrapper objects (HTML §2.7.3 steps 11–14)
  if (value instanceof Boolean) {
    const clone = new Boolean((value as Boolean).valueOf());
    _weakMapSet(seen, value, clone);
    return clone;
  }
  if (value instanceof Number) {
    const clone = new Number((value as Number).valueOf());
    _weakMapSet(seen, value, clone);
    return clone;
  }
  if (value instanceof String) {
    const clone = new String((value as String).valueOf());
    _weakMapSet(seen, value, clone);
    return clone;
  }
  if (_isBigIntObject(value)) {
    const clone = Object(_bigIntValueOf(value));
    _weakMapSet(seen, value, clone);
    return clone;
  }
  if (value instanceof DOMException) {
    const clone = new DOMException(value.message, value.name);
    if (value.stack) clone.stack = value.stack;
    _weakMapSet(seen, value, clone);
    return clone;
  }
  if (_cryptoKeyCloneHelper && _cryptoKeyCloneHelper.isCryptoKey(value)) {
    const clone = _cryptoKeyCloneHelper.cloneCryptoKey(value);
    _weakMapSet(seen, value, clone);
    return clone;
  }
  // Blob / File (synchronous via registered helper)
  if (_blobCloneHelper && _blobCloneHelper.isBlob(value)) {
    const bytes = _blobCloneHelper.getBlobBytes(value);
    const h = _blobCloneHelper;
    const blobClone = h.isFile(value)
      ? new h.FileCtor([bytes], h.getName(value), {
          type: (value as { type: string }).type,
          lastModified: h.getLastModified(value),
        })
      : new h.BlobCtor([bytes], { type: (value as { type: string }).type });
    _weakMapSet(seen, value, blobClone);
    return blobClone;
  }
  if (_isNonCloneablePlatformObject(value)) {
    throw _dataCloneError('structuredClone: platform object cannot be cloned.');
  }
  // ArrayBuffer — copy the bytes; transferred sources are detached after _clone returns.
  if (value instanceof ArrayBuffer) {
    const clone = _cloneArrayBuffer(value);
    _weakMapSet(seen, value, clone);
    return clone;
  }
  if (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer) {
    _weakMapSet(seen, value, value);
    return value;
  }
  // TypedArrays and DataView
  if (ArrayBuffer.isView(value)) {
    const bufClone = _clone(value.buffer, seen, transferSet, transferMap) as ArrayBufferLike;
    let clone: ArrayBufferView;
    if (value instanceof DataView) {
      clone = new DataView(bufClone, value.byteOffset, value.byteLength);
    } else {
      const ctor = value.constructor as new (
        buffer: ArrayBufferLike,
        byteOffset: number,
        length: number,
      ) => ArrayBufferView;
      clone = new ctor(bufClone, value.byteOffset, (value as unknown as { length: number }).length);
    }
    _weakMapSet(seen, value, clone);
    return clone;
  }
  // AggregateError needs constructor arguments that differ from ordinary Error.
  if (value instanceof AggregateError) {
    const clone = new AggregateError([], value.message);
    if (value.stack !== undefined) clone.stack = value.stack;
    if (value.name !== clone.name) clone.name = value.name;
    _weakMapSet(seen, value, clone);
    (clone as { errors: unknown }).errors = _clone(value.errors, seen, transferSet, transferMap);
    if ('cause' in value) {
      (clone as { cause?: unknown }).cause = _clone(
        (value as { cause?: unknown }).cause,
        seen,
        transferSet,
        transferMap,
      );
    }
    return clone;
  }
  // Error (uses built-in Error constructor without invoking user subclasses)
  if (value instanceof Error) {
    const Ctor = _selectErrorConstructor(value);
    const clone = new Ctor(value.message);
    if (value.stack !== undefined) clone.stack = value.stack;
    if (value.name !== clone.name) clone.name = value.name;
    _weakMapSet(seen, value, clone);
    if ('cause' in value) {
      (clone as { cause?: unknown }).cause = _clone(
        (value as { cause?: unknown }).cause,
        seen,
        transferSet,
        transferMap,
      );
    }
    return clone;
  }
  // Map
  if (value instanceof _mapCtor) {
    const clone = new _mapCtor();
    _weakMapSet(seen, value, clone);
    _mapForEach(value, (v, k) => {
      _mapSet(
        clone,
        _clone(k, seen, transferSet, transferMap),
        _clone(v, seen, transferSet, transferMap),
      );
    });
    return clone;
  }
  // Set
  if (value instanceof _setCtor) {
    const clone = new _setCtor();
    _weakMapSet(seen, value, clone);
    _setForEach(value, (v) => {
      _setAdd(clone, _clone(v, seen, transferSet, transferMap));
    });
    return clone;
  }
  // WeakMap / WeakSet — not cloneable
  if (value instanceof _weakMapCtor || value instanceof _weakSetCtor) {
    throw _dataCloneError('structuredClone: WeakMap/WeakSet values cannot be cloned.');
  }
  // Array
  if (_arrayIsArray(value)) {
    const clone = new Array(value.length);
    _weakMapSet(seen, value, clone);
    for (let i = 0; i < value.length; i++) {
      if (_objectHasOwn(value, i)) {
        _defineDataProp(clone, i, _clone(value[i], seen, transferSet, transferMap));
      }
    }
    return clone;
  }
  // Plain objects, null-prototype objects, and userland class instances (HTML §2.7.3).
  const proto = _objectGetPrototypeOf(value);
  const cloneProto = proto === null && value !== _objectProto ? null : _objectProto;
  const clone = _objectCreate(cloneProto);
  _weakMapSet(seen, value, clone);
  const keys = _objectKeys(value);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    _defineDataProp(
      clone,
      key,
      _clone((value as Record<string, unknown>)[key], seen, transferSet, transferMap),
    );
  }
  return clone;
}

// ---------------------------------------------------------------------------
// TextEncoder (WHATWG Encoding §7.4)
// ---------------------------------------------------------------------------
/**
 * WHATWG TextEncoder — encodes strings to UTF-8 bytes.
 *
 * Per the spec, `TextEncoder` supports only UTF-8; there is no label
 * argument. The constructor takes no options and instances are stateless, so
 * one shared encoder can serve a whole module. Lone surrogates in the input
 * are replaced with U+FFFD rather than throwing, matching browsers.
 *
 * ```ts no_run
 * const encoder = new TextEncoder();
 * const bytes = encoder.encode('héllo'); // Uint8Array of UTF-8 bytes
 *
 * // Zero-allocation encoding into an existing buffer:
 * const dest = new Uint8Array(64);
 * const { read, written } = encoder.encodeInto('héllo', dest);
 * ```
 *
 * https://encoding.spec.whatwg.org/#interface-textencoder
 */
export class TextEncoder {
  /** Brand slot enforcing WebIDL receiver checks on prototype members. */
  #brand = true;

  /**
   * Encoding label for this encoder.
   *
   * TextEncoder only supports UTF-8, so this always returns `"utf-8"`.
   *
   * ```ts no_run
   * new TextEncoder().encoding; // "utf-8"
   * ```
   */
  get encoding(): string {
    void this.#brand;
    return 'utf-8';
  }

  /**
   * Encode `input` to a new Uint8Array of UTF-8 bytes.
   *
   * The input is string-coerced and defaults to the empty string. Lone
   * surrogates are encoded as U+FFFD; the method never throws on any string.
   *
   * ```ts no_run
   * const bytes = new TextEncoder().encode('ok');
   * bytes[0]; // 111 ('o')
   * ```
   */
  encode(input: string = ''): Uint8Array {
    void this.#brand;
    return encodeUtf8(_toWebIdlString(input));
  }

  /**
   * Encode as much of `source` as fits into `destination` without allocating.
   *
   * `source` is coerced to a USVString via `String(source)` before validating
   * `destination`. Returns `{ read, written }`: `read` is the number of UTF-16
   * code units consumed (a surrogate pair counts as 2) and `written` is the
   * number of UTF-8 bytes stored. Encoding stops before a character whose full
   * UTF-8 sequence would not fit, so `destination` never receives a partial
   * sequence — resume by re-calling with `source.slice(read)`. Throws a
   * `TypeError` if `destination` is not a `Uint8Array` (including views backed
   * by `SharedArrayBuffer`).
   *
   * ```ts no_run
   * const dest = new Uint8Array(2);
   * const result = new TextEncoder().encodeInto('abc', dest);
   * result.read;    // 2
   * result.written; // 2
   * ```
   */
  encodeInto(
    source: string,
    destination: Uint8Array,
  ): {
    read: number;
    written: number;
  } {
    void this.#brand;
    if (arguments.length < 2) {
      throw new TypeError("Failed to execute 'encodeInto' on 'TextEncoder': 2 arguments required");
    }
    const str = _toWebIdlString(source);
    if (!(destination instanceof Uint8Array)) {
      throw new TypeError('TextEncoder.encodeInto: destination must be a Uint8Array');
    }
    const destLen = destination.length;
    const strLen = str.length;
    if (strLen === 0 || destLen === 0) {
      return { read: 0, written: 0 };
    }
    // Tight ASCII fast path for short strings avoids the JS→Rust boundary.
    if (strLen <= 32) {
      const limit = strLen < destLen ? strLen : destLen;
      let i = 0;
      for (; i < limit; i++) {
        const c = str.charCodeAt(i);
        if (c >= 0x80) break;
        destination[i] = c;
      }
      if (i === limit) {
        return { read: limit, written: limit };
      }
    }
    encodeUtf8Into(str, destination, _encodeIntoOut);
    return { read: _encodeIntoOut[0]!, written: _encodeIntoOut[1]! };
  }
}

const _encodeIntoOut = new Uint32Array(2);

patchWebIdlInterface(TextEncoder, {
  tag: 'TextEncoder',
  constructorLength: 0,
  enumerablePrototypeMembers: ['encoding', 'encode', 'encodeInto'],
  memberLengths: { encode: 0, encodeInto: 2 },
});

// ---------------------------------------------------------------------------
// Shared TextDecoder / TextDecoderStream argument helpers
// ---------------------------------------------------------------------------
type TextDecoderEncoding = Exclude<EncodingName, 'replacement'>;

function _resolveTextDecoderInit(
  ctorName: string,
  label: string,
  options: { fatal?: boolean; ignoreBOM?: boolean } | undefined,
): {
  encoding: TextDecoderEncoding;
  fatal: boolean;
  ignoreBOM: boolean;
} {
  const labelStr = _toWebIdlString(label);
  if (options !== undefined && options !== null && typeof options !== 'object') {
    throw new TypeError(`${ctorName}: options must be an object`);
  }
  const encoding = getEncoding(labelStr);
  if (encoding === null || encoding === 'replacement') {
    throw new RangeError(`${ctorName}: unsupported encoding '${labelStr}'`);
  }
  const fatal = options !== undefined && options !== null ? Boolean(options.fatal) : false;
  const ignoreBOM = options !== undefined && options !== null ? Boolean(options.ignoreBOM) : false;
  return { encoding, fatal, ignoreBOM };
}

function _isAllowSharedBufferSource(input: unknown): input is AllowSharedBufferSource {
  return (
    ArrayBuffer.isView(input) ||
    input instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer !== 'undefined' && input instanceof SharedArrayBuffer)
  );
}

function _extractBytesFromBufferSource(input: AllowSharedBufferSource): Uint8Array {
  if (ArrayBuffer.isView(input)) {
    const len = input.byteLength;
    if (len === 0) return _EMPTY_BYTES;
    return new Uint8Array(input.buffer, input.byteOffset, len);
  }
  const len = input.byteLength;
  if (len === 0) return _EMPTY_BYTES;
  return new Uint8Array(input);
}

// ---------------------------------------------------------------------------
// TextDecoder (WHATWG Encoding §7.2)
// ---------------------------------------------------------------------------
/**
 * WHATWG TextDecoder — decodes bytes from any WHATWG Encoding Standard
 * encoding to strings.
 *
 * The constructor accepts all WHATWG Encoding Standard labels (UTF-8,
 * UTF-16LE, UTF-16BE, `x-user-defined`, all 28 single-byte legacy encodings,
 * and CJK legacy encodings `gbk`, `gb18030`, `big5`, `euc-jp`, `iso-2022-jp`,
 * `shift_jis`, `euc-kr`) matched ASCII case-insensitively after trimming ASCII
 * whitespace. Unknown labels and `replacement` labels throw a `RangeError`.
 *
 * Malformed input is replaced with U+FFFD by default, or throws a `TypeError`
 * when constructed with `fatal: true`. A leading BOM is stripped for UTF-8 and
 * UTF-16 unless `ignoreBOM: true`.
 *
 * Passing `{ stream: true }` to `decode()` preserves incomplete multi-byte
 * sequences, UTF-16 surrogates, and ISO-2022-JP shift state across chunks.
 * Finish a streaming sequence with a final non-streaming `decode()` call. A
 * decoder used for streaming is stateful; use one instance per stream.
 *
 * ```ts no_run
 * new TextDecoder().decode(new Uint8Array([0x68, 0x69])); // "hi"
 * new TextDecoder('windows-1252').decode(new Uint8Array([0x80])); // "€"
 *
 * // Chunked decoding — "€" (0xE2 0x82 0xAC) split across two reads:
 * const decoder = new TextDecoder();
 * decoder.decode(new Uint8Array([0xe2, 0x82]), { stream: true }); // ""
 * decoder.decode(new Uint8Array([0xac])); // "€"
 * ```
 *
 * https://encoding.spec.whatwg.org/#interface-textdecoder
 */
export class TextDecoder {
  /** Normalized encoding name selected from the constructor label. @internal */
  #encoding: TextDecoderEncoding;
  /** Whether malformed input throws `TypeError` instead of emitting U+FFFD. @internal */
  #fatal: boolean;
  /** Whether an initial BOM is preserved in UTF-8/UTF-16 output. @internal */
  #ignoreBOM: boolean;
  /** Underlying stateful WHATWG decoder instance. @internal */
  #decoder: EncodingDecoder;
  /** Tracks whether the previous `decode()` call left streaming state open. @internal */
  #doNotFlush = false;

  /**
   * Create a TextDecoder for a WHATWG encoding label.
   *
   * `label` defaults to `'utf-8'`, is matched ASCII case-insensitively after
   * stripping leading/trailing ASCII whitespace, and throws `RangeError` for
   * unknown labels or `replacement` labels. `fatal` causes malformed sequences
   * to throw `TypeError` instead of emitting U+FFFD; `ignoreBOM` preserves a
   * leading BOM for UTF-8 and UTF-16 encodings.
   *
   * ```ts no_run
   * const decoder = new TextDecoder('utf8', { fatal: true });
   * decoder.encoding; // "utf-8"
   * new TextDecoder('shift_jis').encoding; // "shift_jis"
   * ```
   */
  constructor(
    label: string = 'utf-8',
    options?: {
      fatal?: boolean;
      ignoreBOM?: boolean;
    },
  ) {
    const resolved = _resolveTextDecoderInit('TextDecoder', label, options);
    this.#encoding = resolved.encoding;
    this.#fatal = resolved.fatal;
    this.#ignoreBOM = resolved.ignoreBOM;
    this.#decoder = createDecoder(resolved.encoding);
  }

  /**
   * Normalized lowercase WHATWG encoding name (e.g. `"utf-8"`, `"utf-16le"`,
   * `"windows-1252"`, `"shift_jis"`).
   *
   * ```ts no_run
   * new TextDecoder('unicode-1-1-utf-8').encoding; // "utf-8"
   * new TextDecoder('latin1').encoding; // "windows-1252"
   * ```
   */
  get encoding(): string {
    return this.#encoding;
  }

  /**
   * Whether malformed input throws a `TypeError` instead of emitting U+FFFD.
   *
   * ```ts no_run
   * new TextDecoder('utf-8', { fatal: true }).fatal; // true
   * ```
   */
  get fatal(): boolean {
    return this.#fatal;
  }

  /**
   * Whether an initial BOM is preserved in decoded UTF-8/UTF-16 output.
   *
   * `false` means a leading BOM is skipped, matching browser defaults.
   *
   * ```ts no_run
   * new TextDecoder('utf-8', { ignoreBOM: true }).ignoreBOM; // true
   * ```
   */
  get ignoreBOM(): boolean {
    return this.#ignoreBOM;
  }

  /**
   * Decode `input` to a string.
   *
   * `input` may be an `ArrayBuffer`, `SharedArrayBuffer`, or any
   * `ArrayBufferView` (including views backed by `SharedArrayBuffer`).
   * Omitting `input` or passing `undefined` decodes an empty byte sequence,
   * flushing any buffered streaming state. Passing `null` or any non-buffer
   * value throws a `TypeError`.
   *
   * With `stream: true`, incomplete multi-byte sequences and decoder state are
   * retained for the next `decode()` call. Finish the stream with a final
   * non-streaming call (`stream: false`, the default). In fatal mode, a
   * `TypeError` is thrown on any malformed sequence and all streaming state
   * (including BOM tracking) is reset.
   *
   * ```ts no_run
   * const decoder = new TextDecoder();
   * for await (const chunk of byteStream) {
   *   process(decoder.decode(chunk, { stream: true }));
   * }
   * process(decoder.decode()); // flush
   * ```
   */
  decode(
    input?: AllowSharedBufferSource,
    options?: {
      stream?: boolean;
    },
  ): string {
    // Brand check via private field access before argument validation.
    void this.#encoding;
    if (input !== undefined && !_isAllowSharedBufferSource(input)) {
      throw new TypeError(
        'TextDecoder.decode: input must be an ArrayBuffer, SharedArrayBuffer, or ArrayBufferView',
      );
    }
    if (options !== undefined && options !== null && typeof options !== 'object') {
      throw new TypeError('TextDecoder.decode: options must be an object');
    }
    // Convert options.stream before reading input bytes so buffers detached by
    // an options getter decode as empty (WHATWG Encoding §7.2 / WebIDL order).
    const streaming = options !== undefined && options !== null ? Boolean(options.stream) : false;
    const bytes = input === undefined ? _EMPTY_BYTES : _extractBytesFromBufferSource(input);

    if (!this.#doNotFlush) {
      this.#decoder.reset();
    }
    this.#doNotFlush = streaming;
    return this.#decoder.decode(bytes, !streaming, this.#fatal, this.#ignoreBOM);
  }
}

patchWebIdlInterface(TextDecoder, {
  tag: 'TextDecoder',
  constructorLength: 0,
  enumerablePrototypeMembers: ['encoding', 'fatal', 'ignoreBOM', 'decode'],
  memberLengths: { decode: 0 },
});

// ---------------------------------------------------------------------------
// TextEncoderStream (WHATWG Encoding §7.5)
// ---------------------------------------------------------------------------
/**
 * WHATWG TextEncoderStream — transforms a stream of strings into UTF-8 bytes.
 *
 * Implements the `GenericTransformStream` and `TextEncoderCommon` mixins from
 * the WHATWG Encoding Standard. Each chunk written to `writable` is coerced to
 * a string and encoded as UTF-8 `Uint8Array` chunks on `readable`. A leading
 * surrogate at the end of a chunk is held back until the next non-empty chunk
 * arrives (or replaced with U+FFFD on flush), so astral code points split
 * across chunks are encoded without corruption. Empty chunks emit nothing.
 *
 * ```ts no_run
 * const byteStream = ReadableStream.from(['hello ', 'world']).pipeThrough(
 *   new TextEncoderStream(),
 * );
 * ```
 *
 * https://encoding.spec.whatwg.org/#interface-textencoderstream
 */
export class TextEncoderStream {
  /** Readable side yielding UTF-8 `Uint8Array` chunks. @internal */
  #readable: ReadableStream<Uint8Array>;
  /** Writable side accepting string chunks. @internal */
  #writable: WritableStream<string>;

  /**
   * Create a new UTF-8 `TextEncoderStream`.
   *
   * Takes no arguments. Backpressure propagates naturally through the
   * underlying `TransformStream`.
   *
   * ```ts no_run
   * const encoderStream = new TextEncoderStream();
   * encoderStream.encoding; // "utf-8"
   * ```
   */
  constructor() {
    let pendingHighSurrogate = -1;
    const { TransformStream: TransformStreamCtor } = _getStreamCtors();
    const transform = new TransformStreamCtor<string, Uint8Array>({
      transform(chunk, controller) {
        const str = _toWebIdlString(chunk);
        if (str.length === 0) return;

        // Fast path when no leading surrogate is pending from the prior chunk.
        if (pendingHighSurrogate === -1) {
          const last = str.charCodeAt(str.length - 1);
          if (last < 0xd800 || last > 0xdbff) {
            controller.enqueue(encodeUtf8(str));
            return;
          }
          pendingHighSurrogate = last;
          if (str.length > 1) {
            controller.enqueue(encodeUtf8(str.slice(0, str.length - 1)));
          }
          return;
        }

        const first = str.charCodeAt(0);
        let prefix: Uint8Array;
        let startIdx: number;
        if (first >= 0xdc00 && first <= 0xdfff) {
          const cp = 0x10000 + ((pendingHighSurrogate - 0xd800) << 10) + (first - 0xdc00);
          prefix = new Uint8Array([
            0xf0 | (cp >> 18),
            0x80 | ((cp >> 12) & 0x3f),
            0x80 | ((cp >> 6) & 0x3f),
            0x80 | (cp & 0x3f),
          ]);
          startIdx = 1;
        } else {
          prefix = new Uint8Array([0xef, 0xbf, 0xbd]);
          startIdx = 0;
        }
        pendingHighSurrogate = -1;

        let endIdx = str.length;
        if (endIdx > startIdx) {
          const last = str.charCodeAt(endIdx - 1);
          if (last >= 0xd800 && last <= 0xdbff) {
            pendingHighSurrogate = last;
            endIdx--;
          }
        }
        if (startIdx >= endIdx) {
          controller.enqueue(prefix);
          return;
        }
        const rest = encodeUtf8(str.slice(startIdx, endIdx));
        const combined = new Uint8Array(prefix.byteLength + rest.byteLength);
        combined.set(prefix, 0);
        combined.set(rest, prefix.byteLength);
        controller.enqueue(combined);
      },
      flush(controller) {
        if (pendingHighSurrogate !== -1) {
          pendingHighSurrogate = -1;
          controller.enqueue(new Uint8Array([0xef, 0xbf, 0xbd]));
        }
      },
    });
    this.#readable = transform.readable;
    this.#writable = transform.writable;
  }

  /**
   * Encoding name for this stream; always `"utf-8"`.
   *
   * ```ts no_run
   * new TextEncoderStream().encoding; // "utf-8"
   * ```
   */
  get encoding(): string {
    void this.#readable;
    return 'utf-8';
  }

  /**
   * Readable side emitting UTF-8 encoded `Uint8Array` chunks.
   *
   * ```ts no_run
   * const reader = new TextEncoderStream().readable.getReader();
   * ```
   */
  get readable(): ReadableStream<Uint8Array> {
    return this.#readable;
  }

  /**
   * Writable side accepting string chunks to encode to UTF-8.
   *
   * ```ts no_run
   * const writer = new TextEncoderStream().writable.getWriter();
   * ```
   */
  get writable(): WritableStream<string> {
    return this.#writable;
  }
}

patchWebIdlInterface(TextEncoderStream, {
  tag: 'TextEncoderStream',
  constructorLength: 0,
  enumerablePrototypeMembers: ['encoding', 'readable', 'writable'],
});

// ---------------------------------------------------------------------------
// TextDecoderStream (WHATWG Encoding §7.6)
// ---------------------------------------------------------------------------
/**
 * WHATWG TextDecoderStream — transforms a stream of byte chunks into decoded
 * strings using any WHATWG Encoding Standard encoding.
 *
 * Implements the `GenericTransformStream` and `TextDecoderCommon` mixins from
 * the WHATWG Encoding Standard. Each chunk written to `writable` must be an
 * `ArrayBuffer`, `SharedArrayBuffer`, or `ArrayBufferView`; invalid chunks
 * error both sides with `TypeError`. Multi-byte sequences split across chunks
 * are buffered until complete, and empty output produces no readable chunk.
 *
 * ```ts no_run
 * const textStream = response.body.pipeThrough(new TextDecoderStream('utf-8'));
 * for await (const chunk of textStream) {
 *   console.log(chunk);
 * }
 * ```
 *
 * https://encoding.spec.whatwg.org/#interface-textdecoderstream
 */
export class TextDecoderStream {
  /** Normalized encoding name. @internal */
  #encoding: TextDecoderEncoding;
  /** Whether malformed input errors the stream with `TypeError`. @internal */
  #fatal: boolean;
  /** Whether a leading BOM is preserved for UTF-8/UTF-16 streams. @internal */
  #ignoreBOM: boolean;
  /** Readable side yielding decoded string chunks. @internal */
  #readable: ReadableStream<string>;
  /** Writable side accepting `AllowSharedBufferSource` byte chunks. @internal */
  #writable: WritableStream<AllowSharedBufferSource>;

  /**
   * Create a `TextDecoderStream` for a WHATWG encoding label.
   *
   * `label` defaults to `'utf-8'` and throws `RangeError` for unsupported or
   * `replacement` labels. `options.fatal` makes invalid byte sequences error
   * the stream with `TypeError`, and `options.ignoreBOM` preserves an initial
   * BOM in UTF-8/UTF-16 output.
   *
   * ```ts no_run
   * const decoderStream = new TextDecoderStream('utf-8', { fatal: true });
   * decoderStream.encoding; // "utf-8"
   * ```
   */
  constructor(
    label: string = 'utf-8',
    options?: {
      fatal?: boolean;
      ignoreBOM?: boolean;
    },
  ) {
    const resolved = _resolveTextDecoderInit('TextDecoderStream', label, options);
    this.#encoding = resolved.encoding;
    this.#fatal = resolved.fatal;
    this.#ignoreBOM = resolved.ignoreBOM;
    const decoder = createDecoder(resolved.encoding);
    const fatal = resolved.fatal;
    const ignoreBOM = resolved.ignoreBOM;

    const { TransformStream: TransformStreamCtor } = _getStreamCtors();
    const transform = new TransformStreamCtor<AllowSharedBufferSource, string>({
      transform(chunk, controller) {
        if (!_isAllowSharedBufferSource(chunk)) {
          throw new TypeError(
            'TextDecoderStream: chunk must be an ArrayBuffer, SharedArrayBuffer, or ArrayBufferView',
          );
        }
        const bytes = _extractBytesFromBufferSource(chunk);
        const text = decoder.decode(bytes, false, fatal, ignoreBOM);
        if (text.length > 0) {
          controller.enqueue(text);
        }
      },
      flush(controller) {
        const text = decoder.decode(_EMPTY_BYTES, true, fatal, ignoreBOM);
        if (text.length > 0) {
          controller.enqueue(text);
        }
      },
    });
    this.#readable = transform.readable;
    this.#writable = transform.writable;
  }

  /**
   * Normalized lowercase WHATWG encoding name (e.g. `"utf-8"`, `"shift_jis"`).
   *
   * ```ts no_run
   * new TextDecoderStream('ascii').encoding; // "windows-1252"
   * ```
   */
  get encoding(): string {
    return this.#encoding;
  }

  /**
   * Whether invalid byte sequences error the stream with `TypeError`.
   *
   * ```ts no_run
   * new TextDecoderStream('utf-8', { fatal: true }).fatal; // true
   * ```
   */
  get fatal(): boolean {
    return this.#fatal;
  }

  /**
   * Whether a leading BOM is preserved in UTF-8/UTF-16 output.
   *
   * ```ts no_run
   * new TextDecoderStream('utf-8', { ignoreBOM: true }).ignoreBOM; // true
   * ```
   */
  get ignoreBOM(): boolean {
    return this.#ignoreBOM;
  }

  /**
   * Readable side yielding decoded string chunks.
   *
   * ```ts no_run
   * const reader = new TextDecoderStream().readable.getReader();
   * ```
   */
  get readable(): ReadableStream<string> {
    return this.#readable;
  }

  /**
   * Writable side accepting `ArrayBuffer`, `SharedArrayBuffer`, or
   * `ArrayBufferView` chunks.
   *
   * ```ts no_run
   * const writer = new TextDecoderStream().writable.getWriter();
   * ```
   */
  get writable(): WritableStream<AllowSharedBufferSource> {
    return this.#writable;
  }
}

patchWebIdlInterface(TextDecoderStream, {
  tag: 'TextDecoderStream',
  constructorLength: 0,
  enumerablePrototypeMembers: ['encoding', 'fatal', 'ignoreBOM', 'readable', 'writable'],
});
