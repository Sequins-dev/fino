/**
 * internal:realm/envelope — control metadata for realm messages.
 *
 * A realm message is two independent things: an opaque clone of a user value,
 * and the runtime's own description of what that value is for. This module owns
 * the second part.
 *
 * Keeping them separate matters for two reasons. Control information nested
 * inside the cloned payload can be forged — any realm able to post a plain
 * object could previously fabricate an RPC response or a termination request
 * simply by setting the right property on it. And a relay that only needs to
 * know *where* a message is going should not have to deserialize *what* it
 * contains; a header it can read on its own lets a message be forwarded, or
 * recognised as a control signal, without ever decoding the payload.
 *
 * The encoding is deliberately small and fixed: a version byte, a kind byte, and
 * a correlation id. It is not a general serialization format, and it never
 * carries user data.
 *
 * @internal
 */

/**
 * What a realm message is for.
 *
 * `message` is ordinary application traffic — everything else is runtime
 * protocol that used to ride as a magic property on the payload.
 */
export const EnvelopeKind = {
  /** Application `postMessage` traffic. The payload is the user's value. */
  Message: 0,
  /** Invoke the child's default export. Payload is the argument list. */
  Call: 1,
  /** Successful result of a `Call`. Payload is the return value. */
  CallResult: 2,
  /** Failed `Call`. Payload describes the error. */
  CallError: 3,
  /** Ask a realm to shut down. No payload. */
  Terminate: 4,
  /** Facade request from child to parent. Payload holds specifier/method/args. */
  RpcRequest: 5,
  /** Terminal facade response. Payload is the result, or an error description. */
  RpcResponse: 6,
  /** One item of a streaming facade response. */
  RpcChunk: 7,
  /** End of a streaming facade response. No payload. */
  RpcEnd: 8,
  /** Failure of a streaming facade response. Payload describes the error. */
  RpcError: 9,
  /** Begin a child-to-parent write stream. Payload holds specifier/method/args. */
  SinkStart: 10,
  /** One item written to a child-to-parent write stream. */
  SinkChunk: 11,
  /** End of a child-to-parent write stream. No payload. */
  SinkEnd: 12,
  /** Abort of a child-to-parent write stream. Payload describes the error. */
  SinkError: 13,
  /** Begin a parent-to-child read stream. Payload holds specifier/method/args. */
  RpcStreamRequest: 14,
  /** Normalized V8 coverage submitted by a child to its owning Realm. */
  Coverage: 15,
  /**
   * Bytes a child with virtual standard output wrote to stdout or stderr,
   * forwarded to its owning Realm. The correlation is the descriptor (1 or 2);
   * the payload is a `Uint8Array`.
   */
  Stdio: 16,
  /** Evaluate source code inside a REPL Realm. Correlation is the request id; payload is the source string. */
  ReplEval: 17,
  /** Successful result of a `ReplEval`. Correlation is the request id; payload is the evaluated value. */
  ReplEvalResult: 18,
  /** Failed `ReplEval`. Correlation is the request id; payload describes the error (`{ message, stack? }`). */
  ReplEvalError: 19,
} as const;

export type EnvelopeKindValue = (typeof EnvelopeKind)[keyof typeof EnvelopeKind];

/** Envelope metadata describing a realm message. */
export interface Envelope {
  kind: EnvelopeKindValue;
  /**
   * Request identifier tying a response, chunk, end, or error back to the
   * request that produced it. Zero when the kind does not correlate.
   */
  correlation: number;
}

const VERSION = 1;
/** version + kind + float64 correlation id. */
const HEADER_BYTES = 10;

const KIND_VALUES = new Set<number>(Object.values(EnvelopeKind));
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
// Reusable 8-byte float64/uint8 union to encode/decode correlation IDs without
// allocating a `DataView` per frame.
const CORRELATION_F64 = new Float64Array(1);
const CORRELATION_U8 = new Uint8Array(CORRELATION_F64.buffer);

/** An ordinary application message, the default when no header is present. */
export function messageEnvelope(): Envelope {
  return { kind: EnvelopeKind.Message, correlation: 0 };
}

/**
 * Encode envelope metadata for transport alongside a payload.
 *
 * ```ts no_run
 * import { encodeEnvelope, EnvelopeKind } from 'internal:realm/envelope';
 *
 * const header = encodeEnvelope({ kind: EnvelopeKind.RpcResponse, correlation: 7 });
 * ```
 */
export function encodeEnvelope(envelope: Envelope): Uint8Array {
  const bytes = new Uint8Array(HEADER_BYTES);
  bytes[0] = VERSION;
  bytes[1] = envelope.kind;
  CORRELATION_F64[0] = envelope.correlation;
  if (IS_LITTLE_ENDIAN) {
    bytes[2] = CORRELATION_U8[0]!;
    bytes[3] = CORRELATION_U8[1]!;
    bytes[4] = CORRELATION_U8[2]!;
    bytes[5] = CORRELATION_U8[3]!;
    bytes[6] = CORRELATION_U8[4]!;
    bytes[7] = CORRELATION_U8[5]!;
    bytes[8] = CORRELATION_U8[6]!;
    bytes[9] = CORRELATION_U8[7]!;
  } else {
    bytes[2] = CORRELATION_U8[7]!;
    bytes[3] = CORRELATION_U8[6]!;
    bytes[4] = CORRELATION_U8[5]!;
    bytes[5] = CORRELATION_U8[4]!;
    bytes[6] = CORRELATION_U8[3]!;
    bytes[7] = CORRELATION_U8[2]!;
    bytes[8] = CORRELATION_U8[1]!;
    bytes[9] = CORRELATION_U8[0]!;
  }
  return bytes;
}

/**
 * Decode envelope metadata produced by `encodeEnvelope`.
 *
 * Returns an ordinary `Message` envelope for absent, truncated, or otherwise
 * unrecognised headers. A message whose header cannot be understood is treated
 * as application traffic rather than as a control signal, so a malformed or
 * future-versioned header can never be mistaken for a termination request or an
 * RPC response.
 *
 * ```ts no_run
 * import { decodeEnvelope } from 'internal:realm/envelope';
 *
 * const envelope = decodeEnvelope(header);
 * ```
 */
export function decodeEnvelope(header: Uint8Array | undefined): Envelope {
  if (header === undefined || header.byteLength < HEADER_BYTES) return messageEnvelope();
  if (header[0] !== VERSION) return messageEnvelope();
  const kind = header[1]!;
  if (!KIND_VALUES.has(kind)) return messageEnvelope();
  if (IS_LITTLE_ENDIAN) {
    CORRELATION_U8[0] = header[2]!;
    CORRELATION_U8[1] = header[3]!;
    CORRELATION_U8[2] = header[4]!;
    CORRELATION_U8[3] = header[5]!;
    CORRELATION_U8[4] = header[6]!;
    CORRELATION_U8[5] = header[7]!;
    CORRELATION_U8[6] = header[8]!;
    CORRELATION_U8[7] = header[9]!;
  } else {
    CORRELATION_U8[7] = header[2]!;
    CORRELATION_U8[6] = header[3]!;
    CORRELATION_U8[5] = header[4]!;
    CORRELATION_U8[4] = header[5]!;
    CORRELATION_U8[3] = header[6]!;
    CORRELATION_U8[2] = header[7]!;
    CORRELATION_U8[1] = header[8]!;
    CORRELATION_U8[0] = header[9]!;
  }
  return { kind: kind as EnvelopeKindValue, correlation: CORRELATION_F64[0]! };
}
