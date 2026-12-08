/**
 * safetensors decoding as hostile input.
 *
 * A table of malformed files, each refused with the `SafetensorsError` code
 * of the rule it breaks; the edge cases the format allows (empty files,
 * scalars, zero-size and misaligned tensors, padding); and fuzzing: every
 * truncation of a valid file and thousands of seeded byte mutations either
 * decode or throw a `SafetensorsError`, never another error, and never leave
 * a buffer behind.
 */
import { describe, it } from 'fino:test/test';
import { tensor } from 'fino:tensor';
import { SafetensorsError, decodeSafetensors, encodeSafetensors } from 'fino:tensor/io';
import { backendFor } from 'internal:tensor/create';
import { poolFor } from 'internal:tensor/pool';
import {
  DEFAULT_MAX_HEADER_BYTES,
  MAX_TENSORS,
  headerLength,
  layout,
  parseHeader,
} from 'internal:tensor/safetensors';

const text = new TextEncoder();

/** A file from a raw header (a string, or a value to stringify) and data bytes. */
function file(
  header: string | object | Uint8Array,
  data: Uint8Array | number[] = [],
  options: { prefix?: bigint } = {},
): Uint8Array {
  const json =
    header instanceof Uint8Array
      ? header
      : text.encode(typeof header === 'string' ? header : JSON.stringify(header));
  const bytes = Uint8Array.from(data);
  const out = new Uint8Array(8 + json.byteLength + bytes.byteLength);
  new DataView(out.buffer).setBigUint64(0, options.prefix ?? BigInt(json.byteLength), true);
  out.set(json, 8);
  out.set(bytes, 8 + json.byteLength);
  return out;
}

const f32 = (...values: number[]) => new Uint8Array(new Float32Array(values).buffer);

/** The error decoding `bytes` throws, which must be a SafetensorsError. */
function refusal(bytes: Uint8Array, options = {}): SafetensorsError {
  try {
    decodeSafetensors(bytes, { device: 'cpu', ...options }).dispose();
  } catch (error) {
    if (error instanceof SafetensorsError) return error;
    throw error;
  }
  throw new Error('the file was accepted');
}

const live = () => poolFor(backendFor('cpu')).stats().live;

const entry = (dtype: string, shape: number[], begin: number, end: number) => ({
  dtype,
  shape,
  data_offsets: [begin, end],
});

describe('safetensors refuses malformed files', () => {
  const cases: [string, Uint8Array, string, RegExp?][] = [
    ['an empty file', new Uint8Array(0), 'truncated'],
    ['a file shorter than the prefix', new Uint8Array(5), 'truncated'],
    ['a zero-length header', file('', [], { prefix: 0n }), 'syntax'],
    ['a one-byte header', file('{', [], { prefix: 1n }), 'syntax'],
    ['a header past the end of the file', file('{}', [], { prefix: 64n }), 'truncated'],
    [
      'a header larger than the limit',
      file('{}', [], { prefix: BigInt(DEFAULT_MAX_HEADER_BYTES + 1) }),
      'limit',
    ],
    ['a header length near 2**64', file('{}', [], { prefix: 2n ** 64n - 1n }), 'limit'],
    ['a header not starting with {', file(' {}'), 'syntax', /begin with \{/],
    ['a byte-order mark', file('﻿{}'), 'syntax'],
    ['an array header', file('[]'), 'syntax'],
    ['invalid JSON', file('{"a":}'), 'syntax', /not JSON/],
    ['trailing garbage', file('{} x'), 'syntax'],
    [
      'invalid UTF-8',
      file(Uint8Array.of(0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d)),
      'syntax',
      /UTF-8/,
    ],
    [
      'a duplicate tensor',
      file(
        `{"a":${JSON.stringify(entry('U8', [1], 0, 1))},"a":${JSON.stringify(entry('U8', [1], 1, 2))}}`,
        [1, 2],
      ),
      'duplicate',
      /"a"/,
    ],
    [
      'a duplicate field',
      file('{"a":{"dtype":"U8","dtype":"U8","shape":[1],"data_offsets":[0,1]}}', [1]),
      'duplicate',
    ],
    ['duplicate metadata keys', file('{"__metadata__":{"k":"1","k":"2"}}'), 'duplicate'],
    ['metadata that is not an object', file({ __metadata__: ['x'] }), 'structure'],
    [
      'a metadata value that is not a string',
      file({ __metadata__: { step: 3 } }),
      'structure',
      /"step"/,
    ],
    ['an entry that is not an object', file({ a: 5 }), 'structure'],
    ['an entry that is null', file({ a: null }), 'structure'],
    [
      'an unknown field',
      file({ a: { ...entry('U8', [1], 0, 1), extra: 1 } }, [1]),
      'structure',
      /"extra"/,
    ],
    ['a missing field', file({ a: { dtype: 'U8', shape: [1] } }, [1]), 'structure', /data_offsets/],
    ['an empty name', file({ '': entry('U8', [1], 0, 1) }, [1]), 'structure'],
    // Escapes let valid UTF-8 JSON spell a lone surrogate, which no UTF-8 writer can.
    [
      'a name with a lone surrogate',
      file('{"w\\ud800":{"dtype":"U8","shape":[1],"data_offsets":[0,1]}}', [1]),
      'syntax',
      /surrogate/,
    ],
    [
      'a metadata key with a lone surrogate',
      file('{"__metadata__":{"\\udc00":"v"}}'),
      'syntax',
      /surrogate/,
    ],
    [
      'a metadata value with a lone surrogate',
      file('{"__metadata__":{"k":"v\\ud83d"}}'),
      'syntax',
      /surrogate/,
    ],
    ['an unknown dtype', file({ a: entry('F17', [1], 0, 4) }, [0, 0, 0, 0]), 'dtype', /unknown/],
    ['an unsupported dtype', file({ a: entry('I8', [1], 0, 1) }, [1]), 'dtype', /cannot hold/],
    ['a lowercase dtype', file({ a: entry('f32', [1], 0, 4) }, [0, 0, 0, 0]), 'dtype'],
    [
      'a dtype that is not a string',
      file({ a: { dtype: 1, shape: [1], data_offsets: [0, 1] } }, [1]),
      'dtype',
    ],
    [
      'a shape that is not an array',
      file({ a: { dtype: 'U8', shape: 1, data_offsets: [0, 1] } }, [1]),
      'shape',
    ],
    ['a negative size', file({ a: entry('U8', [-1], 0, 0) }), 'shape'],
    [
      'a fractional size',
      file({ a: entry('U8', [1.5], 0, 1) }, [1]),
      'structure',
      /integer literal/,
    ],
    [
      'a size written 1.0',
      file('{"a":{"dtype":"U8","shape":[1.0],"data_offsets":[0,1]}}', [1]),
      'structure',
      /1\.0 at byte/,
    ],
    [
      'a size written 1e0',
      file('{"a":{"dtype":"U8","shape":[1e0],"data_offsets":[0,1]}}', [1]),
      'structure',
      /1e0 at byte/,
    ],
    ['a string size', file({ a: entry('U8', ['1' as unknown as number], 0, 1) }, [1]), 'shape'],
    ['rank 9', file({ a: entry('U8', [1, 1, 1, 1, 1, 1, 1, 1, 1], 0, 1) }, [1]), 'shape', /rank 9/],
    ['an unaddressable shape', file({ a: entry('F64', [2 ** 26, 2 ** 26, 4], 0, 8) }), 'shape'],
    [
      'a size beyond the safe integers',
      file('{"a":{"dtype":"U8","shape":[9007199254740993],"data_offsets":[0,1]}}', [1]),
      'shape',
    ],
    ['one offset', file({ a: { dtype: 'U8', shape: [1], data_offsets: [0] } }, [1]), 'offsets'],
    ['negative offsets', file({ a: entry('U8', [1], -1, 0) }, [1]), 'offsets'],
    ['fractional offsets', file({ a: entry('U8', [1], 0.5, 1.5) }, [1]), 'structure'],
    [
      'an offset written 1.0',
      file('{"a":{"dtype":"U8","shape":[1],"data_offsets":[0,1.0]}}', [1]),
      'structure',
      /integer literal/,
    ],
    [
      'an offset written 0E0',
      file('{"a":{"dtype":"U8","shape":[1],"data_offsets":[0E0,1]}}', [1]),
      'structure',
      /integer literal/,
    ],
    [
      'an end before the begin',
      file({ a: entry('U8', [0], 1, 0) }, [1]),
      'offsets',
      /before begin/,
    ],
    [
      'a range smaller than its shape',
      file({ a: entry('F32', [2], 0, 4) }, f32(1)),
      'offsets',
      /takes 8/,
    ],
    ['a range larger than its shape', file({ a: entry('F32', [1], 0, 8) }, f32(1, 2)), 'offsets'],
    [
      'a range past the end',
      file({ a: entry('F32', [2], 0, 8) }, f32(1)),
      'offsets',
      /data section holds 4/,
    ],
    [
      'a gap before the first tensor',
      file({ a: entry('U8', [1], 1, 2) }, [0, 1]),
      'offsets',
      /belong to no tensor/,
    ],
    [
      'a gap between tensors',
      file({ a: entry('U8', [1], 0, 1), b: entry('U8', [1], 2, 3) }, [0, 1, 2]),
      'offsets',
      /belong to no tensor/,
    ],
    [
      'overlapping tensors',
      file({ a: entry('U8', [2], 0, 2), b: entry('U8', [2], 1, 3) }, [0, 1, 2]),
      'offsets',
      /overlapping/,
    ],
    [
      'two tensors over the same bytes',
      file({ a: entry('F32', [1], 0, 4), b: entry('F32', [1], 0, 4) }, f32(1)),
      'offsets',
      /overlapping/,
    ],
    [
      'bytes after the last tensor',
      file({ a: entry('U8', [1], 0, 1) }, [0, 1]),
      'offsets',
      /end at 1/,
    ],
    ['data without tensors', file({}, [0]), 'offsets'],
    [
      'a bool that is not 0 or 1',
      file({ a: entry('BOOL', [3], 0, 3) }, [1, 0, 2]),
      'value',
      /element 2/,
    ],
  ];
  for (const [name, bytes, code, message] of cases) {
    it(name, (t) => {
      const before = live();
      const error = refusal(bytes);
      t.equal(error.code, code, error.message);
      if (message) t.match(error.message, message);
      t.equal(live(), before, 'no buffer is left behind');
    });
  }

  it('applies the caller limits before reading the header', (t) => {
    const bytes = file({ a: entry('U8', [4], 0, 4) }, [1, 2, 3, 4]);
    t.equal(refusal(bytes, { maxBytes: bytes.byteLength - 1 }).code, 'limit');
    t.equal(refusal(bytes, { maxHeaderBytes: 8 }).code, 'limit');
    using ok = decodeSafetensors(bytes, { device: 'cpu', maxBytes: bytes.byteLength });
    t.equal(ok.tensors.size, 1);
    t.throws(() => decodeSafetensors(bytes, { maxBytes: -1 }), RangeError);
    t.throws(() => decodeSafetensors(bytes, { maxHeaderBytes: 1.5 }), RangeError);
  });

  it('refuses a value that is not bytes', (t) => {
    t.throws(() => decodeSafetensors([1, 2] as unknown as Uint8Array), TypeError);
  });

  it('disposes the tensors made before a late failure', async (t) => {
    const before = live();
    const bytes = file({ a: entry('F32', [1], 0, 4), b: entry('BOOL', [1], 4, 5) }, [...f32(1), 7]);
    t.equal(refusal(bytes).code, 'value');
    t.equal(live(), before);
  });
});

// JSON.parse builds whatever a header describes, and tens of millions of
// containers in a 100 MiB header exhaust the heap, which ends the process.
// The header text is scanned against the format's shape first; these are
// scaled-down versions of headers that crashed the process before that.
describe('safetensors refuses a hostile header before parsing it', () => {
  it('refuses deep nesting at the fourth level', (t) => {
    const deep = '{"a":'.repeat(1_000_000);
    const error = refusal(file(deep));
    t.equal(error.code, 'structure', error.message);
    t.match(error.message, /deeper than 3 at byte 15\b/);
  });

  it('refuses nested arrays at the second one', (t) => {
    const deep = '{"a":' + '['.repeat(1_000_000);
    const error = refusal(file(deep));
    t.equal(error.code, 'structure', error.message);
    t.match(error.message, /an array holds a container at byte 6\b/);
  });

  it('refuses a container inside an array at the first one', (t) => {
    const wide = '{"a":[' + '{},'.repeat(1_000_000) + '{}]}';
    const error = refusal(file(wide));
    t.equal(error.code, 'structure', error.message);
    t.match(error.message, /an array holds a container at byte 6\b/);
  });

  it('refuses a long array', (t) => {
    const long = `{"a":{"dtype":"U8","shape":[${'1,'.repeat(1_000_000)}1],"data_offsets":[0,1]}}`;
    const error = refusal(file(long, [1]));
    t.equal(error.code, 'structure', error.message);
    t.match(error.message, /more than 64 values/);
  });

  it('refuses more members than tensors it allows', (t) => {
    const members = Array.from({ length: MAX_TENSORS + 2 }, (_, i) => `"${i}":{}`);
    const error = refusal(file(`{${members.join(',')}}`));
    t.equal(error.code, 'limit', error.message);
    t.match(error.message, new RegExp(`more than ${MAX_TENSORS} tensors`));
  });
});

describe('safetensors accepts what the format allows', () => {
  it('reads an empty file', (t) => {
    using contents = decodeSafetensors(file('{}'), { device: 'cpu' });
    t.equal(contents.tensors.size, 0);
    t.deepEqual(contents.metadata, {});
  });

  it('reads scalars and zero-size tensors', async (t) => {
    using contents = decodeSafetensors(
      file(
        { e: entry('F32', [0, 3], 0, 0), s: entry('F32', [], 0, 4), z: entry('I64', [2, 0], 4, 4) },
        f32(2.5),
      ),
      { device: 'cpu' },
    );
    t.deepEqual(contents.tensors.get('s')!.shape, []);
    t.equal(await contents.tensors.get('s')!.item(), 2.5);
    t.deepEqual(contents.tensors.get('e')!.shape, [0, 3]);
    t.deepEqual(contents.tensors.get('z')!.shape, [2, 0]);
  });

  it('reads tensors that are out of order and misaligned', async (t) => {
    // A u8 first puts the f32 at byte 1: valid, if no writer here makes it.
    const data = [9, ...f32(1.5, -2)];
    using contents = decodeSafetensors(
      file({ w: entry('F32', [2], 1, 9), b: entry('U8', [1], 0, 1) }, data),
      { device: 'cpu' },
    );
    t.deepEqual([...contents.tensors.keys()], ['b', 'w']);
    t.deepEqual([...(await contents.tensors.get('w')!.data())], [1.5, -2]);
    t.deepEqual([...(await contents.tensors.get('b')!.data())], [9]);
  });

  it('accepts header padding and whitespace', (t) => {
    for (const header of ['{}        ', '{}\n', '{ "__metadata__" : { "a" : "b" } }  ']) {
      using contents = decodeSafetensors(file(header), { device: 'cpu' });
      t.equal(contents.tensors.size, 0, JSON.stringify(header));
    }
  });

  it('keeps __proto__ as an ordinary tensor and metadata name', async (t) => {
    const bytes = file(
      `{"__metadata__":{"__proto__":"m"},"__proto__":${JSON.stringify(entry('U8', [1], 0, 1))}}`,
      [5],
    );
    using contents = decodeSafetensors(bytes, { device: 'cpu' });
    t.deepEqual([...(await contents.tensors.get('__proto__')!.data())], [5]);
    t.ok(Object.hasOwn(contents.metadata, '__proto__'));
    t.equal(Object.getPrototypeOf(contents.metadata), Object.prototype);
    t.ok(Object.isFrozen(contents.metadata));
  });

  it('copies the bytes, so the caller may reuse them', async (t) => {
    const bytes = file({ a: entry('U8', [2], 0, 2) }, [1, 2]);
    using contents = decodeSafetensors(bytes, { device: 'cpu' });
    bytes.fill(0);
    t.deepEqual([...(await contents.tensors.get('a')!.data())], [1, 2]);
  });
});

describe('safetensors header primitives', () => {
  it('checks the prefix length and reads it as little-endian', (t) => {
    t.throws(() => headerLength(new Uint8Array(4), 100), RangeError);
    const prefix = new Uint8Array([2, 0, 0, 0, 0, 0, 0, 0]);
    t.equal(headerLength(prefix, 10), 2);
  });

  it('refuses a header that does not fit the stated file size', (t) => {
    t.throws(() => parseHeader(text.encode('{}'), 9), SafetensorsError);
  });

  it('lays out tensors widest first, then by name, aligned', (t) => {
    const plan = layout(
      [
        { name: 'b', dtype: 'u8', shape: [3] },
        { name: 'a', dtype: 'f16', shape: [3] },
        { name: 'c', dtype: 'f64', shape: [1] },
        { name: 'd', dtype: 'f16', shape: [1] },
      ],
      { note: 'x' },
    );
    t.equal(plan.dataStart % 8, 0);
    t.deepEqual(
      plan.entries.map((e) => [e.name, e.begin, e.end]),
      [
        ['c', 0, 8],
        ['a', 8, 14],
        ['d', 14, 16],
        ['b', 16, 19],
      ],
    );
    t.equal(plan.byteLength, plan.dataStart + 19);
    const parsed = parseHeader(plan.header.subarray(8), plan.byteLength);
    t.deepEqual(parsed.metadata, { note: 'x' });
    t.deepEqual(
      parsed.entries.map((e) => e.name),
      ['c', 'a', 'd', 'b'],
    );
    const json = plan.header.subarray(8);
    const close = json.lastIndexOf(0x7d);
    t.ok(
      json.subarray(close + 1).every((byte) => byte === 0x20),
      'padded with spaces',
    );
  });

  it('refuses names and metadata it cannot write', (t) => {
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (error) {
        return (error as SafetensorsError).code;
      }
      return null;
    };
    t.equal(
      code(() => layout([{ name: '', dtype: 'u8', shape: [] }], undefined)),
      'invalid',
    );
    t.equal(
      code(() => layout([{ name: '__metadata__', dtype: 'u8', shape: [] }], undefined)),
      'invalid',
    );
    t.equal(
      code(() =>
        layout(
          [
            { name: 'a', dtype: 'u8', shape: [] },
            { name: 'a', dtype: 'u8', shape: [] },
          ],
          undefined,
        ),
      ),
      'invalid',
    );
    t.equal(
      code(() => layout([], { n: 1 as unknown as string })),
      'invalid',
    );
    t.equal(
      code(() => layout([], [] as unknown as Record<string, string>)),
      'invalid',
    );
  });
});

/** A deterministic xorshift stream, so a fuzz failure reproduces. */
function xorshift(seed: number) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state;
  };
}

describe('safetensors fuzzing', () => {
  async function valid(): Promise<Uint8Array> {
    using a = tensor(
      [
        [1.5, -2],
        [0.25, 8],
      ],
      { dtype: 'f32' },
    );
    using b = tensor([true, false, true]);
    using c = tensor([1, -1], { dtype: 'i64' });
    using d = tensor([0.5, -0.5, 3], { dtype: 'bf16' });
    return await encodeSafetensors({ a, b, c, d }, { metadata: { step: '7' } });
  }

  it('refuses every truncation of a valid file', async (t) => {
    const bytes = await valid();
    const before = live();
    for (let length = 0; length < bytes.byteLength; length++) {
      const error = refusal(bytes.subarray(0, length));
      t.ok(['truncated', 'offsets', 'syntax'].includes(error.code), `${length}: ${error.code}`);
    }
    t.equal(live(), before);
  });

  it('refuses every extension of a valid file', async (t) => {
    const bytes = await valid();
    for (let extra = 1; extra <= 16; extra++) {
      const longer = new Uint8Array(bytes.byteLength + extra);
      longer.set(bytes);
      t.equal(refusal(longer).code, 'offsets');
    }
  });

  it('decodes or refuses with a SafetensorsError under random mutation', async (t) => {
    const bytes = await valid();
    const next = xorshift(0x5afe);
    const before = live();
    const codes = new Map<string, number>();
    let accepted = 0;
    for (let trial = 0; trial < 3000; trial++) {
      const mutated = bytes.slice();
      const flips = 1 + (next() % 4);
      for (let i = 0; i < flips; i++) {
        // Mostly the prefix and header, where the structure is.
        const span = next() % 4 === 0 ? mutated.byteLength : Math.min(mutated.byteLength, 200);
        mutated[next() % span] = next() & 0xff;
      }
      try {
        decodeSafetensors(mutated, { device: 'cpu' }).dispose();
        accepted++;
      } catch (error) {
        if (!(error instanceof SafetensorsError)) {
          t.fail(`trial ${trial} threw ${(error as Error).name}: ${(error as Error).message}`);
          return;
        }
        codes.set(error.code, (codes.get(error.code) ?? 0) + 1);
      }
    }
    t.ok(accepted > 0, `some mutations only change values: ${accepted}`);
    t.ok(codes.size >= 4, `refusals span rules: ${[...codes].join(' ')}`);
    t.equal(live(), before, 'no buffer is left behind');
  });

  it('refuses random header JSON with a SafetensorsError', (t) => {
    const next = xorshift(91);
    const pieces = [
      '{',
      '}',
      '[',
      ']',
      ',',
      ':',
      '"a"',
      '"b"',
      '"dtype"',
      '"shape"',
      '"data_offsets"',
      '"F32"',
      '"U8"',
      '"BOOL"',
      '0',
      '1',
      '4',
      '-1',
      '1e3',
      '0.5',
      'null',
      'true',
      '"__metadata__"',
    ];
    let checked = 0;
    for (let trial = 0; trial < 2000; trial++) {
      let header = '{';
      const length = 1 + (next() % 24);
      for (let i = 0; i < length; i++) header += pieces[next() % pieces.length];
      try {
        decodeSafetensors(file(header, [0, 0, 0, 0]), { device: 'cpu' }).dispose();
      } catch (error) {
        if (!(error instanceof SafetensorsError)) {
          t.fail(`${header} threw ${(error as Error).name}: ${(error as Error).message}`);
          return;
        }
        checked++;
      }
    }
    t.ok(checked > 1900, `${checked} refused`);
  });
});
