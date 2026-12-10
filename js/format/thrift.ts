/**
 * fino:format/thrift — Apache Thrift Binary, Compact, and JSON protocols with declarative struct codecs.
 *
 * Implements the three standard Apache Thrift interchange protocols over one
 * shared {@link Protocol} contract:
 *
 * - {@link BinaryProtocol} (`TBinaryProtocol`) — fixed-width big-endian wire
 *   encoding with strict and legacy RPC message framing.
 * - {@link CompactProtocol} (`TCompactProtocol`) — dense delta-encoded field
 *   headers, zig-zag LEB128 integers, and folded boolean nibbles (the protocol
 *   used by Apache Parquet metadata).
 * - {@link JSONProtocol} (`TJSONProtocol`) — interoperable text JSON framing
 *   with lossless 64-bit integers and unpadded base64 binary payloads.
 *
 * On top of the protocol layer, this module provides two ergonomics tiers:
 *
 * 1. **Declarative typed structs** ({@link defineStruct}, {@link thriftList},
 *    {@link thriftSet}, {@link thriftMap}) — define a schema once with numeric
 *    field ids, scalar/container/nested-struct codecs, and required/optional
 *    rules to encode and decode typed TypeScript objects across any protocol
 *    without hand-writing switch tables.
 * 2. **Schema-less dynamic values** ({@link readStruct}, {@link writeStruct},
 *    {@link readValue}, {@link writeValue}, {@link skip}) — inspect, skip, or
 *    transcode arbitrary Thrift payloads without a schema.
 *
 * ## Design notes
 *
 * - A protocol instance is one-directional, fixed at construction: pass no
 *   arguments to build a writer (read output via `bytes()`), or pass a
 *   `Uint8Array` to build a reader (inspect cursor via `position()`).
 * - 64-bit signed integers (`i64`) use `bigint` so values beyond `2^53 - 1`
 *   round-trip without precision loss.
 * - Malformed or truncated wire streams throw {@link ThriftError} (extending
 *   `ParseError` from `fino:parsing/scanner`) with byte offsets; programmer
 *   misuse throws `TypeError` or `RangeError`.
 * - Declarative structs write fields in ascending field-id order for compact
 *   delta efficiency and skip unrecognized or wire-mismatched fields on decode.
 *
 * Authoritative specifications:
 *
 * - [Thrift Binary Protocol](https://github.com/apache/thrift/blob/master/doc/specs/thrift-binary-protocol.md)
 * - [Thrift Compact Protocol](https://github.com/apache/thrift/blob/master/doc/specs/thrift-compact-protocol.md)
 * - [Thrift Interface Description Language](https://thrift.apache.org/docs/idl)
 *
 * ## Example
 *
 * ```ts no_run
 * import {
 *   BinaryProtocol,
 *   CompactProtocol,
 *   defineStruct,
 *   thriftList,
 *   thriftMap,
 * } from 'fino:format/thrift';
 *
 * interface Event {
 *   id: bigint;
 *   name: string;
 *   tags: string[];
 *   attrs?: Map<string, number>;
 * }
 *
 * const EventCodec = defineStruct<Event>({
 *   id: { id: 1, type: 'i64', required: true },
 *   name: { id: 2, type: 'string', required: true },
 *   tags: { id: 3, type: thriftList('string'), required: true },
 *   attrs: { id: 4, type: thriftMap('string', 'i32'), optional: true },
 * });
 *
 * const compactBytes = EventCodec.encode(
 *   { id: 42n, name: 'deploy', tags: ['prod'], attrs: new Map([['code', 200]]) },
 *   CompactProtocol,
 * );
 * const decoded = EventCodec.decode(compactBytes, CompactProtocol);
 * const binaryBytes = EventCodec.encode(decoded, BinaryProtocol);
 * console.log(binaryBytes.byteLength);
 * ```
 */
export {
  TType,
  TMessageType,
  CType,
  ttypeToCompact,
  compactToTtype,
  ThriftError,
} from 'internal:format/thrift/types';
export { ByteReader, ByteWriter } from 'internal:format/thrift/io';
export {
  ProtocolBase,
  type Protocol,
  type MessageHeader,
  type FieldHeader,
  type MapHeader,
  type ListHeader,
} from 'internal:format/thrift/protocol';
export { BinaryProtocol } from 'internal:format/thrift/binary';
export { CompactProtocol } from 'internal:format/thrift/compact';
export { JSONProtocol } from 'internal:format/thrift/json';
export {
  skip,
  readValue,
  writeValue,
  readStruct,
  writeStruct,
  type ThriftValue,
} from 'internal:format/thrift/value';
export {
  defineStruct,
  thriftList,
  thriftSet,
  thriftMap,
  type ProtocolConstructor,
  type ThriftCodec,
  type ThriftFieldDescriptor,
  type ThriftScalarType,
  type ThriftScalarValue,
  type ThriftSpecValue,
  type ThriftStructCodec,
  type ThriftStructOptions,
  type ThriftStructSchema,
  type ThriftTypeSpec,
} from 'internal:format/thrift/struct';
