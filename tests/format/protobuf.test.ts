/**
 * Protocol Buffers wire-format compatibility and schema codec tests.
 */
import { describe, it } from 'fino:test/test';
import { defineMessage, ProtobufError, type MessageCodec } from 'fino:format/protobuf';

interface Test1 {
  a: number;
}

const Test1: MessageCodec<Test1> = defineMessage<Test1>({
  a: { number: 1, type: 'int32' },
});

interface Child {
  label: string;
}

const Child: MessageCodec<Child> = defineMessage<Child>({
  label: { number: 1, type: 'string' },
});

interface Sample {
  id: number;
  delta: number;
  enabled: boolean;
  total: bigint;
  ratio: number;
  name: string;
  payload: Uint8Array;
  scores: number[];
  aliases: string[];
  child?: Child;
}

const Sample: MessageCodec<Sample> = defineMessage<Sample>({
  id: { number: 1, type: 'uint32' },
  delta: { number: 2, type: 'sint32' },
  enabled: { number: 3, type: 'bool' },
  total: { number: 4, type: 'uint64' },
  ratio: { number: 5, type: 'double' },
  name: { number: 6, type: 'string' },
  payload: { number: 7, type: 'bytes' },
  scores: { number: 8, type: 'sint32', repeated: true },
  aliases: { number: 9, type: 'string', repeated: true },
  child: { number: 10, type: Child, optional: true },
});

describe('fino:format/protobuf compatibility', () => {
  it('matches the canonical protobuf int32 example', (t) => {
    t.deepEqual(Array.from(Test1.encode({ a: 150 })), [0x08, 0x96, 0x01]);
    t.deepEqual(Test1.decode(new Uint8Array([0x08, 0x96, 0x01])), { a: 150 });
  });

  it('matches protobuf length-delimited string encoding', (t) => {
    interface Test2 {
      b: string;
    }
    const Test2 = defineMessage<Test2>({
      b: { number: 2, type: 'string' },
    });
    t.deepEqual(
      Array.from(Test2.encode({ b: 'testing' })),
      [0x12, 0x07, 0x74, 0x65, 0x73, 0x74, 0x69, 0x6e, 0x67],
    );
  });

  it('round-trips scalar, packed, repeated, and nested fields', (t) => {
    const value: Sample = {
      id: 42,
      delta: -17,
      enabled: true,
      total: 9_007_199_254_740_993n,
      ratio: Math.PI,
      name: 'fino ✓',
      payload: new Uint8Array([0, 1, 2, 255]),
      scores: [-2, 0, 9],
      aliases: ['runtime', 'reactor'],
      child: { label: 'nested' },
    };
    t.deepEqual(Sample.decode(Sample.encode(value)), value);
  });

  it('omits default scalar values and restores protobuf defaults', (t) => {
    const encoded = Sample.encode({
      id: 0,
      delta: 0,
      enabled: false,
      total: 0n,
      ratio: 0,
      name: '',
      payload: new Uint8Array(),
      scores: [],
      aliases: [],
    });
    t.equal(encoded.byteLength, 0);
    t.deepEqual(Sample.decode(encoded), {
      id: 0,
      delta: 0,
      enabled: false,
      total: 0n,
      ratio: 0,
      name: '',
      payload: new Uint8Array(),
      scores: [],
      aliases: [],
    });
  });

  it('accepts packed and expanded encodings for repeated numeric fields', (t) => {
    // Field 8, expanded values -2, 0, 9 (ZigZag: 3, 0, 18).
    const expanded = new Uint8Array([0x40, 0x03, 0x40, 0x00, 0x40, 0x12]);
    t.deepEqual(Sample.decode(expanded).scores, [-2, 0, 9]);
    const packed = Sample.encode({
      id: 0,
      delta: 0,
      enabled: false,
      total: 0n,
      ratio: 0,
      name: '',
      payload: new Uint8Array(),
      scores: [-2, 0, 9],
      aliases: [],
    });
    t.deepEqual(Array.from(packed), [0x42, 0x03, 0x03, 0x00, 0x12]);
  });

  it('accepts packed input for a schema that emits expanded values', (t) => {
    interface Expanded {
      values: number[];
    }
    const Expanded = defineMessage<Expanded>({
      values: { number: 1, type: 'uint32', repeated: true, packed: false },
    });
    t.deepEqual(Expanded.decode(new Uint8Array([0x0a, 0x03, 0x01, 0x02, 0x03])), {
      values: [1, 2, 3],
    });
    t.deepEqual(
      Array.from(Expanded.encode({ values: [1, 2, 3] })),
      [0x08, 0x01, 0x08, 0x02, 0x08, 0x03],
    );
  });

  it('round-trips IEEE-754 non-finite floating-point values', (t) => {
    interface Floating {
      float: number;
      double: number;
    }
    const Floating = defineMessage<Floating>({
      float: { number: 1, type: 'float' },
      double: { number: 2, type: 'double' },
    });
    const decoded = Floating.decode(Floating.encode({ float: Infinity, double: NaN }));
    t.equal(decoded.float, Infinity);
    t.ok(Number.isNaN(decoded.double));
  });

  it('skips unknown fields and applies last-one-wins for scalar fields', (t) => {
    const bytes = new Uint8Array([0x08, 0x01, 0x98, 0x06, 0x07, 0x08, 0x02]);
    t.deepEqual(Test1.decode(bytes), { a: 2 });
  });

  it('merges repeated singular submessage occurrences field-by-field and concatenates repeated fields', (t) => {
    interface Leaf {
      p: number;
      q: number;
    }
    const Leaf = defineMessage<Leaf>({
      p: { number: 1, type: 'int32' },
      q: { number: 2, type: 'int32' },
    });
    interface Sub {
      a: number;
      b: number;
      tags: string[];
      leaf?: Leaf;
    }
    const Sub = defineMessage<Sub>({
      a: { number: 1, type: 'int32' },
      b: { number: 2, type: 'int32' },
      tags: { number: 3, type: 'string', repeated: true },
      leaf: { number: 4, type: Leaf, optional: true },
    });
    interface Wrapper {
      sub?: Sub;
    }
    const Wrapper = defineMessage<Wrapper>({
      sub: { number: 1, type: Sub, optional: true },
    });

    const first = Wrapper.encode({
      sub: { a: 1, b: 0, tags: ['x'], leaf: { p: 10, q: 0 } },
    });
    const second = Wrapper.encode({
      sub: { a: 0, b: 2, tags: ['y'], leaf: { p: 0, q: 20 } },
    });
    const combined = new Uint8Array(first.byteLength + second.byteLength);
    combined.set(first, 0);
    combined.set(second, first.byteLength);

    t.deepEqual(Wrapper.decode(combined), {
      sub: { a: 1, b: 2, tags: ['x', 'y'], leaf: { p: 10, q: 20 } },
    });
  });
});

describe('fino:format/protobuf validation', () => {
  it('rejects invalid and reserved field numbers', (t) => {
    t.throws(() => defineMessage<Test1>({ a: { number: 0, type: 'int32' } }), ProtobufError);
    t.throws(() => defineMessage<Test1>({ a: { number: 19_000, type: 'int32' } }), ProtobufError);
  });

  it('rejects duplicate field numbers', (t) => {
    interface Duplicate {
      a: number;
      b: number;
    }
    t.throws(
      () =>
        defineMessage<Duplicate>({
          a: { number: 1, type: 'uint32' },
          b: { number: 1, type: 'uint32' },
        }),
      /duplicate/i,
    );
  });

  it('rejects truncated and invalid wire data', (t) => {
    t.throws(() => Sample.decode(new Uint8Array([0x32, 0x05, 0x61])), ProtobufError);
    t.throws(() => Sample.decode(new Uint8Array([0x0f])), ProtobufError);
  });

  it('enforces recursion depth limit on deeply nested unknown groups and submessages', (t) => {
    // 150 nested unknown start-group tags (field 2, wireType 3 => 0x13).
    const deepGroups = new Uint8Array(150).fill(0x13);
    t.throws(
      () => Test1.decode(deepGroups),
      (err) => err instanceof ProtobufError && /recursion depth/i.test(err.message),
    );

    // Build a 105-deep chain of nested submessage codecs and matching wire bytes.
    let codec: MessageCodec<Record<string, unknown>> = defineMessage<Record<string, unknown>>({});
    let nested = new Uint8Array(0);
    for (let i = 0; i < 105; i++) {
      const inner = codec;
      codec = defineMessage<{ child?: Record<string, unknown> }>({
        child: { number: 1, type: inner, optional: true },
      }) as unknown as MessageCodec<Record<string, unknown>>;
      const lenBytes: number[] = [];
      let n = nested.byteLength;
      do {
        let b = n & 0x7f;
        n >>>= 7;
        if (n > 0) b |= 0x80;
        lenBytes.push(b);
      } while (n > 0);
      const next = new Uint8Array(1 + lenBytes.length + nested.byteLength);
      next[0] = 0x0a;
      next.set(lenBytes, 1);
      next.set(nested, 1 + lenBytes.length);
      nested = next;
    }
    t.throws(
      () => codec.decode(nested),
      (err) => err instanceof ProtobufError && /recursion depth/i.test(err.message),
    );
  });

  it('handles high field numbers (>64), packed fixed-width/varint arrays, multi-byte bools, and truncated packed fields', (t) => {
    interface HighAndPacked {
      highStr: string;
      fixed32s: number[];
      doubles: number[];
      sint32s: number[];
      flag: boolean;
    }
    const Codec = defineMessage<HighAndPacked>({
      highStr: { number: 200, type: 'string' },
      fixed32s: { number: 2, type: 'fixed32', repeated: true },
      doubles: { number: 3, type: 'double', repeated: true },
      sint32s: { number: 4, type: 'sint32', repeated: true },
      flag: { number: 5, type: 'bool' },
    });
    const value: HighAndPacked = {
      highStr: 'hello-ascii-and-é😀',
      fixed32s: [0, 1, 0xdeadbeef],
      doubles: [-1.5, 0, 3.25],
      sint32s: [0, -1, 1, -1000, 1000],
      flag: true,
    };
    const encoded = Codec.encode(value);
    t.deepEqual(Codec.decode(encoded), value, 'high field numbers and packed fields round-trip');

    // Multi-byte varint encoding for bool (field 5, wireType 0 => 0x28; varint 0x80 0x01 = 128 => true; 0x80 0x00 = 0 => false)
    t.equal(
      Codec.decode(new Uint8Array([0x28, 0x80, 0x01])).flag,
      true,
      'non-zero multi-byte varint bool is true',
    );
    t.equal(
      Codec.decode(new Uint8Array([0x28, 0x80, 0x00])).flag,
      false,
      'zero multi-byte varint bool is false',
    );

    // Truncated packed fixed32 field (field 2, wireType 2 => 0x12, length 3 is not a multiple of 4)
    t.throws(
      () => Codec.decode(new Uint8Array([0x12, 0x03, 0x01, 0x02, 0x03])),
      ProtobufError,
      'rejects truncated packed fixed32 payload',
    );
    // Packed field claiming more bytes than remaining buffer
    t.throws(
      () => Codec.decode(new Uint8Array([0x22, 0x05, 0x01, 0x02])),
      ProtobufError,
      'rejects packed varint exceeding buffer',
    );
  });
});
