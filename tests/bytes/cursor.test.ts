/**
 * fino:bytes/cursor: fixed-width round trips, LEB128/zig-zag/QUIC varints
 * against reference encodings, overflow and truncation errors, windows,
 * patching, subclass error hooks, and LSB-first bit packing.
 */
import { describe, it } from 'fino:test/test';
import {
  BitReader,
  BitWriter,
  ByteCursorError,
  ByteReader,
  ByteWriter,
  quicVarintLength,
  varUintLength,
} from 'fino:bytes/cursor';

const bytesOf = (writer: ByteWriter) => [...writer.bytes()];
const reader = (values: number[]) => new ByteReader(new Uint8Array(values));

function refUleb(value: bigint): number[] {
  const out: number[] = [];
  do {
    let byte = Number(value & 0x7fn);
    value >>= 7n;
    if (value !== 0n) byte |= 0x80;
    out.push(byte);
  } while (value !== 0n);
  return out;
}

function refSleb(value: bigint): number[] {
  const out: number[] = [];
  for (;;) {
    const byte = Number(value & 0x7fn);
    value >>= 7n;
    if ((value === 0n && !(byte & 0x40)) || (value === -1n && byte & 0x40)) {
      out.push(byte);
      return out;
    }
    out.push(byte | 0x80);
  }
}

const UNSIGNED: bigint[] = [
  0n,
  1n,
  127n,
  128n,
  300n,
  16383n,
  16384n,
  2n ** 28n - 1n,
  2n ** 28n,
  2n ** 31n,
  2n ** 32n - 1n,
  2n ** 32n,
  2n ** 35n,
  2n ** 53n - 1n,
  2n ** 56n,
  2n ** 63n,
  2n ** 64n - 1n,
];

const SIGNED: bigint[] = [
  0n,
  1n,
  -1n,
  63n,
  -64n,
  64n,
  -65n,
  2n ** 31n - 1n,
  -(2n ** 31n),
  2n ** 31n,
  2n ** 53n - 1n,
  -(2n ** 53n - 1n),
  2n ** 63n - 1n,
  -(2n ** 63n),
];

describe('fino:bytes/cursor fixed width', () => {
  it('round-trips integers and floats in both byte orders', (t) => {
    const w = new ByteWriter(0);
    for (const le of [false, true]) {
      w.writeUint8(0xfe);
      w.writeInt8(-2);
      w.writeUint16(0xbeef, le);
      w.writeInt16(-2, le);
      w.writeUint32(0xdeadbeef, le);
      w.writeInt32(-2, le);
      w.writeBigUint64(0xfedcba9876543210n, le);
      w.writeBigInt64(-2n, le);
      w.writeFloat32(1.5, le);
      w.writeFloat64(Math.PI, le);
    }
    const r = new ByteReader(w.bytes());
    for (const le of [false, true]) {
      t.equal(r.readUint8(), 0xfe);
      t.equal(r.readInt8(), -2);
      t.equal(r.readUint16(le), 0xbeef);
      t.equal(r.readInt16(le), -2);
      t.equal(r.readUint32(le), 0xdeadbeef);
      t.equal(r.readInt32(le), -2);
      t.equal(r.readBigUint64(le), 0xfedcba9876543210n);
      t.equal(r.readBigInt64(le), -2n);
      t.equal(r.readFloat32(le), 1.5);
      t.equal(r.readFloat64(le), Math.PI);
    }
    t.ok(r.done);
  });

  it('defaults to big-endian like DataView', (t) => {
    const w = new ByteWriter();
    w.writeUint32(0x01020304);
    w.writeUint16(0x0506, true);
    t.deepEqual(bytesOf(w), [1, 2, 3, 4, 6, 5]);
  });

  it('reads byte spans, UTF-8, and C strings', (t) => {
    const w = new ByteWriter(16);
    t.equal(w.writeUtf8('h€llo'), 7);
    w.writeBytes(new TextEncoder().encode('ab\0c'));
    const source = w.bytes();
    const r = new ByteReader(source);
    t.equal(r.readUtf8(7), 'h€llo');
    t.equal(r.readCString(), 'ab');
    t.equal(r.peekUint8(), 0x63);
    const tail = r.readBytes(1);
    t.equal(tail.buffer, source.buffer, 'readBytes aliases the input');
    t.equal(r.peekUint8(), -1);
    t.throws(() => reader([0x61, 0x62]).readCString(), ByteCursorError);
    t.throws(() => reader([0xff]).readUtf8(1, true), TypeError);
    t.equal(reader([0xff]).readUtf8(1), '�');
  });

  it('grows past its initial capacity and patches earlier bytes', (t) => {
    const w = new ByteWriter(16);
    w.writeUint32(0);
    for (let i = 0; i < 1000; i++) w.writeUint8(i);
    w.setUint32(0, w.length - 4);
    w.setUint16(4, 0xabcd, true);
    w.setUint8(6, 9);
    const r = new ByteReader(w.bytes());
    t.equal(r.readUint32(), 1000);
    t.equal(r.readUint16(true), 0xabcd);
    t.equal(r.readUint8(), 9);
    t.throws(() => w.setUint32(w.length - 2, 1), ByteCursorError);
    t.throws(() => w.setUint16(w.length - 1, 1), ByteCursorError);
    t.throws(() => w.setUint8(-1, 1), ByteCursorError);
    t.throws(() => w.setUint8(0.5, 1), ByteCursorError);
    w.reset();
    t.equal(w.length, 0);
    t.throws(() => new ByteWriter(-1), ByteCursorError);
  });
});

describe('fino:bytes/cursor windows and errors', () => {
  it('reads a window and reports absolute offsets', (t) => {
    const r = new ByteReader(new Uint8Array([9, 9, 1, 2, 9]), 2, 4);
    t.equal(r.position, 2);
    t.equal(r.remaining, 2);
    t.equal(r.readUint16(), 0x0102);
    t.ok(r.done);
    try {
      r.readUint8();
      t.fail('expected truncation');
    } catch (error) {
      t.ok(error instanceof ByteCursorError && error instanceof RangeError);
      t.equal((error as ByteCursorError).offset, 4);
      t.match((error as Error).message, /unexpected end of input .* at byte 4/);
    }
    r.seek(2);
    r.skip(1);
    t.equal(r.readUint8(), 2);
    t.throws(() => r.seek(5), ByteCursorError);
    t.throws(() => r.seek(1.5), ByteCursorError);
    t.throws(() => r.skip(1), ByteCursorError);
    t.throws(() => r.readBytes(-1), ByteCursorError);
    t.throws(() => new ByteReader(new Uint8Array(2), 1, 3), ByteCursorError);
    t.throws(() => new ByteReader(new Uint8Array(2), 2, 1), ByteCursorError);
    t.throws(() => new ByteReader(new Uint8Array(2), 0.5), ByteCursorError);
    t.throws(() => new ByteReader([1] as never), TypeError);
  });

  it('lets subclasses raise their own error type', (t) => {
    class CodecError extends Error {}
    class CodecReader extends ByteReader {
      protected override error(message: string, offset: number): Error {
        return new CodecError(`codec: ${message} (${offset})`);
      }
    }
    const r = new CodecReader(new Uint8Array([0x80]));
    t.throws(
      () => r.readVarUint(),
      (e) => e instanceof CodecError && /truncated varint/.test(String(e)),
    );
    // Every reader failure, not just reads, goes through the hook.
    t.throws(() => r.seek(9), CodecError);
    t.throws(() => new CodecReader(new Uint8Array(1), 0, 2), CodecError);
    const bits = new BitReader(r);
    t.throws(() => bits.read(3.5), CodecError);
    t.throws(() => bits.readBig(65), CodecError);
  });
});

describe('fino:bytes/cursor LEB128', () => {
  it('encodes unsigned values exactly like the reference', (t) => {
    for (const value of UNSIGNED) {
      const w = new ByteWriter();
      w.writeVarUint(value);
      if (value <= BigInt(Number.MAX_SAFE_INTEGER)) w.writeVarUint(Number(value));
      const expected = refUleb(value);
      const twice =
        value <= BigInt(Number.MAX_SAFE_INTEGER) ? [...expected, ...expected] : expected;
      t.deepEqual(bytesOf(w), twice, `writeVarUint ${value}`);
      t.equal(varUintLength(value), expected.length);
      if (value <= BigInt(Number.MAX_SAFE_INTEGER))
        t.equal(varUintLength(Number(value)), expected.length);

      t.equal(reader(expected).readBigVarUint(), value, `readBigVarUint ${value}`);
      t.equal(
        reader(expected).readVarUint32(),
        Number(value & 0xffffffffn),
        `readVarUint32 ${value}`,
      );
      if (value <= BigInt(Number.MAX_SAFE_INTEGER)) {
        t.equal(reader(expected).readVarUint(), Number(value), `readVarUint ${value}`);
      } else {
        t.throws(() => reader(expected).readVarUint(), ByteCursorError, `unsafe ${value}`);
      }
    }
  });

  it('encodes signed values exactly like the reference', (t) => {
    for (const value of SIGNED) {
      const expected = refSleb(value);
      const w = new ByteWriter();
      w.writeVarInt(value);
      t.deepEqual(bytesOf(w), expected, `writeVarInt ${value}n`);
      t.equal(reader(expected).readBigVarInt(), value, `readBigVarInt ${value}`);
      const safe =
        value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER);
      if (safe) {
        const n = new ByteWriter();
        n.writeVarInt(Number(value));
        t.deepEqual(bytesOf(n), expected, `writeVarInt ${value}`);
        t.equal(reader(expected).readVarInt(), Number(value), `readVarInt ${value}`);
      } else {
        t.throws(() => reader(expected).readVarInt(), ByteCursorError);
      }
    }
  });

  it('accepts non-canonical padding but rejects values wider than 64 bits', (t) => {
    t.equal(reader([0x80, 0x80, 0x00]).readVarUint(), 0, 'overlong zero');
    t.equal(reader([0xff, 0x7f]).readVarInt(), -1);
    const max = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01];
    t.equal(reader(max).readBigVarUint(), 2n ** 64n - 1n);
    const tooWide = [...max.slice(0, 9), 0x02];
    for (const read of ['readBigVarUint', 'readVarUint', 'readVarUint32'] as const) {
      t.throws(() => reader(tooWide)[read](), /exceeds 64 bits/, read);
      t.throws(() => reader([...max.slice(0, 9), 0x81, 0x00])[read](), ByteCursorError, read);
    }
    t.throws(() => reader([...new Array(10).fill(0x80), 0]).readBigVarInt(), /exceeds 10 bytes/);
    t.throws(() => reader([...new Array(9).fill(0x80), 0x01]).readBigVarInt(), /64 bits/);
  });

  it('decodes protobuf-style sign-extended int32 through readVarUint32', (t) => {
    const w = new ByteWriter();
    w.writeVarUint(BigInt.asUintN(64, -5n));
    t.equal(w.length, 10);
    t.equal(new ByteReader(w.bytes()).readVarUint32() | 0, -5);
  });

  it('reports truncation at the start of the varint', (t) => {
    for (const read of ['readVarUint', 'readVarUint32', 'readBigVarUint', 'readVarInt'] as const) {
      const r = new ByteReader(new Uint8Array([7, 0x80, 0x80]));
      r.readUint8();
      t.throws(
        () => r[read](),
        (e) => e instanceof ByteCursorError && e.offset === 1,
        read,
      );
    }
  });

  it('rejects values writers cannot encode', (t) => {
    const w = new ByteWriter();
    t.throws(() => w.writeVarUint(-1), ByteCursorError);
    t.throws(() => w.writeVarUint(1.5), ByteCursorError);
    t.throws(() => w.writeVarUint(2 ** 53), ByteCursorError);
    t.throws(() => w.writeVarUint(2n ** 64n), ByteCursorError);
    t.throws(() => w.writeVarUint(-1n), ByteCursorError);
    t.throws(() => w.writeVarInt(2 ** 53), ByteCursorError);
    t.throws(() => w.writeVarInt(2n ** 63n), ByteCursorError);
    t.equal(w.length, 0, 'failed writes leave the buffer unchanged');
  });
});

describe('fino:bytes/cursor zig-zag', () => {
  it('maps small magnitudes to small codes', (t) => {
    const w = new ByteWriter();
    for (const value of [0, -1, 1, -2, 2147483647, -2147483648]) w.writeZigZag32(value);
    t.deepEqual(bytesOf(w).slice(0, 4), [0, 1, 2, 3]);
    const r = new ByteReader(w.bytes());
    for (const value of [0, -1, 1, -2, 2147483647, -2147483648]) t.equal(r.readZigZag32(), value);
    t.deepEqual(bytesOf(w).slice(4, 9), refUleb(4294967294n));
  });

  it('round-trips 64-bit values', (t) => {
    for (const value of SIGNED) {
      const w = new ByteWriter();
      w.writeBigZigZag(value);
      const code = value >= 0n ? value * 2n : -value * 2n - 1n;
      t.deepEqual(bytesOf(w), refUleb(code), `${value}`);
      t.equal(new ByteReader(w.bytes()).readBigZigZag(), value);
    }
  });
});

describe('fino:bytes/cursor QUIC varints', () => {
  it('uses the RFC 9000 appendix A vectors', (t) => {
    const vectors: [number[], bigint][] = [
      [[0xc2, 0x19, 0x7c, 0x5e, 0xff, 0x14, 0xe8, 0x8c], 151288809941952652n],
      [[0x9d, 0x7f, 0x3e, 0x7d], 494878333n],
      [[0x7b, 0xbd], 15293n],
      [[0x25], 37n],
    ];
    for (const [encoded, value] of vectors) {
      t.equal(reader(encoded).readBigQuicVarint(), value);
      const w = new ByteWriter();
      w.writeQuicVarint(value);
      t.deepEqual(bytesOf(w), encoded, `encode ${value}`);
      t.equal(quicVarintLength(value), encoded.length);
    }
    t.equal(reader([0x40, 0x25]).readQuicVarint(), 37, 'non-minimal two-byte form');
    t.equal(reader([0x9d, 0x7f, 0x3e, 0x7d]).readQuicVarint(), 494878333);
    t.throws(
      () => reader([0xc2, 0x19, 0x7c, 0x5e, 0xff, 0x14, 0xe8, 0x8c]).readQuicVarint(),
      ByteCursorError,
    );
  });

  it('round-trips each length boundary as numbers and bigints', (t) => {
    for (const value of [0, 63, 64, 16383, 16384, 2 ** 30 - 1, 2 ** 30, Number.MAX_SAFE_INTEGER]) {
      const w = new ByteWriter();
      w.writeQuicVarint(value);
      w.writeQuicVarint(BigInt(value));
      const r = new ByteReader(w.bytes());
      t.equal(r.readQuicVarint(), value);
      t.equal(r.readBigQuicVarint(), BigInt(value));
      t.equal(w.length, quicVarintLength(value) * 2);
    }
    const w = new ByteWriter();
    w.writeQuicVarint(2n ** 62n - 1n);
    t.equal(new ByteReader(w.bytes()).readBigQuicVarint(), 2n ** 62n - 1n);
  });

  it('rejects out-of-range values and truncated input', (t) => {
    const w = new ByteWriter();
    t.throws(() => w.writeQuicVarint(2n ** 62n), ByteCursorError);
    t.throws(() => w.writeQuicVarint(-1), ByteCursorError);
    t.throws(() => w.writeQuicVarint(0.5), ByteCursorError);
    t.throws(() => quicVarintLength(2n ** 62n), RangeError);
    t.throws(() => reader([]).readQuicVarint(), /truncated QUIC varint/);
    t.throws(() => reader([0x80, 0, 0]).readQuicVarint(), /truncated QUIC varint/);
    t.throws(() => reader([0xc0, 0, 0]).readBigQuicVarint(), ByteCursorError);
  });
});

describe('fino:bytes/cursor bit packing', () => {
  it('packs least-significant bit first and pads the final byte', (t) => {
    const w = new ByteWriter();
    const bits = new BitWriter(w);
    for (const value of [0, 1, 2, 3, 4, 5, 6, 7]) bits.write(value, 3);
    bits.write(1, 1);
    bits.flush();
    bits.flush();
    // Parquet's documented example: 0..7 at width 3 → 0x88 0xc6 0xfa.
    t.deepEqual(bytesOf(w), [0x88, 0xc6, 0xfa, 0x01]);
    const r = new BitReader(new ByteReader(w.bytes()));
    for (const value of [0, 1, 2, 3, 4, 5, 6, 7]) t.equal(r.read(3), value);
    t.equal(r.read(1), 1);
    t.equal(r.read(0), 0);
    t.equal(r.read(7), 0, 'flush padded with zero bits');
    t.throws(() => r.read(1), ByteCursorError);
  });

  it('round-trips every width up to 64 bits', (t) => {
    const w = new ByteWriter();
    const bits = new BitWriter(w);
    for (let width = 0; width <= 32; width++)
      bits.write(width === 0 ? 0 : 2 ** width - 1 - width, width);
    for (let width = 0; width <= 64; width++)
      bits.writeBig((1n << BigInt(width)) - 1n - 3n * BigInt(width), width);
    bits.flush();
    const r = new BitReader(new ByteReader(w.bytes()));
    for (let width = 0; width <= 32; width++)
      t.equal(r.read(width), width === 0 ? 0 : 2 ** width - 1 - width);
    for (let width = 0; width <= 64; width++) {
      t.equal(
        r.readBig(width),
        BigInt.asUintN(width, (1n << BigInt(width)) - 1n - 3n * BigInt(width)),
      );
    }
  });

  it('truncates wide values, aligns, and validates widths', (t) => {
    const w = new ByteWriter();
    const bits = new BitWriter(w);
    bits.write(0xff, 4);
    bits.flush();
    w.writeUint8(0xaa);
    t.deepEqual(bytesOf(w), [0x0f, 0xaa]);
    const bytes = new ByteReader(w.bytes());
    const r = new BitReader(bytes);
    t.equal(r.read(2), 3);
    r.align();
    t.equal(bytes.readUint8(), 0xaa);
    t.throws(() => r.read(33), ByteCursorError);
    t.throws(() => r.readBig(65), ByteCursorError);
    t.throws(() => bits.write(1, -1), ByteCursorError);
    t.throws(() => bits.writeBig(1n, 1.5), ByteCursorError);
  });

  it('readCString respects window end without scanning past it and varint reserve grows cleanly', (t) => {
    // NUL exists at index 5, outside window [1, 4).
    const backing = new Uint8Array([0x00, 0x61, 0x62, 0x63, 0x64, 0x00]);
    const windowed = new ByteReader(backing, 1, 4);
    t.throws(() => windowed.readCString(), /unterminated string/);
    t.equal(windowed.position, 1, 'failed readCString leaves cursor unchanged');

    const okWindow = new ByteReader(backing, 1, 6);
    t.equal(okWindow.readCString(), 'abcd');
    t.equal(okWindow.done, true);

    // Start from minimum initial capacity (16) and write multi-byte 32/64-bit varints across growth.
    const w = new ByteWriter(16);
    const values: Array<number | bigint> = [
      -1,
      -2147483648,
      2147483647,
      Number.MAX_SAFE_INTEGER,
      -Number.MAX_SAFE_INTEGER,
      0x7fffffffffffffffn,
      -0x8000000000000000n,
    ];
    for (const v of values) w.writeVarInt(v);
    w.writeVarUint(Number.MAX_SAFE_INTEGER);
    w.writeVarUint(0xffffffffffffffffn);
    const r = new ByteReader(w.bytes());
    for (const v of values) {
      if (typeof v === 'bigint') t.equal(r.readBigVarInt(), v);
      else t.equal(r.readVarInt(), v);
    }
    t.equal(r.readVarUint(), Number.MAX_SAFE_INTEGER);
    t.equal(r.readBigVarUint(), 0xffffffffffffffffn);
    t.equal(r.done, true);
  });

  it('rejects fractional and NaN widths without consuming input', (t) => {
    const bytes = new ByteReader(new Uint8Array([0xff, 0xff]));
    const r = new BitReader(bytes);
    t.throws(() => r.read(3.5), ByteCursorError);
    t.throws(() => r.read(NaN), ByteCursorError);
    t.throws(() => r.readBig(40.5), ByteCursorError);
    t.equal(bytes.position, 0, 'no byte was pulled by a rejected width');
    t.equal(r.read(3), 7);
    const w = new ByteWriter();
    const bits = new BitWriter(w);
    t.throws(() => bits.write(1, 2.5), ByteCursorError);
    t.throws(() => bits.write(1, NaN), ByteCursorError);
    bits.flush();
    t.equal(w.length, 0, 'nothing was written for a rejected width');
  });
});
