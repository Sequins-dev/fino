/**
 * Thrift's byte cursor: the shared `fino:bytes/cursor` reader with Thrift errors.
 *
 * The binary and compact Thrift protocols read and write through the generic
 * `ByteReader` and `ByteWriter` from `fino:bytes/cursor`: big-endian
 * fixed-width integers for `TBinaryProtocol`, LEB128 varints and zig-zag for
 * `TCompactProtocol`, and the little-endian double the compact protocol
 * stores. This module only adapts failures: the Thrift `ByteReader` raises a
 * `ThriftError` carrying the input and offset instead of the generic
 * `ByteCursorError`, so malformed Thrift is reported in one shape whichever
 * layer detects it. `ByteWriter` is the shared writer unchanged.
 *
 * ```ts no_run
 * import { ByteReader, ByteWriter } from 'internal:format/thrift';
 *
 * const w = new ByteWriter();
 * w.writeVarUint(300); // ULEB128: two bytes
 * w.writeZigZag32(-1); // zig-zag: one byte
 * w.writeInt32(0x01020304); // fixed 4 bytes, big-endian
 *
 * const r = new ByteReader(w.bytes());
 * r.readBigVarUint(); // 300n
 * r.readZigZag32(); // -1
 * r.readInt32(); // 0x01020304
 * r.readUint8(); // throws ThriftError: unexpected end of input
 * ```
 *
 * @internal
 */
import { ByteReader as CursorReader } from 'fino:bytes/cursor';
import { _fail } from './types.ts';

export { ByteWriter } from 'fino:bytes/cursor';

/**
 * `fino:bytes/cursor`'s `ByteReader` raising `ThriftError` on truncated or
 * malformed input.
 *
 * ```ts no_run
 * import { ByteReader } from 'internal:format/thrift';
 *
 * const r = new ByteReader(new Uint8Array([0x00, 0x2a]));
 * r.readInt16(); // 42
 * ```
 *
 * @internal
 */
export class ByteReader extends CursorReader {
  /** Raise a `ThriftError` for a failure at `offset`. */
  protected override error(message: string, offset: number): Error {
    return _fail(this.buffer, offset, message);
  }
}
