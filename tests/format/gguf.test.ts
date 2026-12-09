import { describe, it } from 'fino:test/test';
import { ByteWriter } from 'fino:bytes/cursor';
import { dlopen } from 'fino:ffi';
import { MemoryFileSystem } from 'fino:file/memory';
import { env, os } from 'fino:process';
import {
  DEFAULT_MAX_HEADER_BYTES,
  GGML_TYPES,
  GgufError,
  dequantize,
  dequantizeInto,
  ggmlByteLength,
  ggmlType,
  ggmlTypeByName,
  openGguf,
  parseGguf,
  writeGguf,
  type GgufEntryInput,
} from 'fino:format/gguf';
import { BLOCK_TYPES, makeBlocks } from './fixtures/ggml-blocks.ts';

// SHA-256 of the f32 output of libggml 0.9.9's `dequantize_row_*` for
// `makeBlocks(type, 16, 0x9e3779b9)`. Regenerate only from libggml itself.
const GOLDEN: Record<string, string> = {
  Q4_0: '736b619734fde6c67a55863cf1886f2e1d284684c1fa54a83925d27f6e397634',
  Q4_1: 'ad7ac0fb6f671f42d5a6f3cf37f49019179d3eb6cb26f0d797cb35e3e5df893b',
  Q5_0: '99716698ec52ed9647ee755c27c2089e0019eb42b72d7c7e58c8eb4a49a6d4c5',
  Q5_1: '00cf597ff29344f8a48c9c644f627d9fa6a855252eea34bafe049c21e01afc6c',
  Q8_0: '3d3ac62fc66566bfa3dbf4ffcb2cf20d24c88025445874080ecdfae9e2391180',
  Q2_K: '7c34bee3a43184fe0d632aecb348d8fbd95688146ad435284778d43f2e712b6e',
  Q3_K: 'f233332dd65dc7e3be108cd8168efe17a75e15adc0c01db7a693389844a6314c',
  Q4_K: 'dca99e011fa9fc89b3da4a36448224a37c79245f6b3164952797cc4c65304a65',
  Q5_K: 'e0f0d1fedc9490e90aef0b22571af006c7aac278be456b63fcb6054724721f85',
  Q6_K: '5d1faaefb572dd314a52bcdf81a7bef65f452ddf349f2ac4c9a20174a1a5f81b',
  IQ4_NL: '8d54f2382792aedd2208649e6386b5f59ee679c4fcd8b0c3066eea97283f57f5',
  IQ4_XS: '35c745bf2ecf67490018954aecbf2fc6031d6c497e90ed5814396166b91ae170',
  Q8_K: '1f69ec4cf9a6ec4c770fb0e04d91591b2c356cbb9bbdffc99e46ffd9c2d1d5d6',
};

async function sha256(values: Float32Array): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new Uint8Array(values.buffer as ArrayBuffer)),
  );
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

function bytesOf(view: ArrayBufferView): Uint8Array {
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice();
}

describe('fino:format/gguf — ggml types', () => {
  it('describes every type ggml defines, with block sizes from ggml-common.h', (t) => {
    const expected: Record<string, [number, number, number]> = {
      F32: [0, 1, 4],
      F16: [1, 1, 2],
      Q4_0: [2, 32, 18],
      Q4_1: [3, 32, 20],
      Q5_0: [6, 32, 22],
      Q5_1: [7, 32, 24],
      Q8_0: [8, 32, 34],
      Q8_1: [9, 32, 36],
      Q2_K: [10, 256, 84],
      Q3_K: [11, 256, 110],
      Q4_K: [12, 256, 144],
      Q5_K: [13, 256, 176],
      Q6_K: [14, 256, 210],
      Q8_K: [15, 256, 292],
      IQ2_XXS: [16, 256, 66],
      IQ2_XS: [17, 256, 74],
      IQ3_XXS: [18, 256, 98],
      IQ1_S: [19, 256, 50],
      IQ4_NL: [20, 32, 18],
      IQ3_S: [21, 256, 110],
      IQ2_S: [22, 256, 82],
      IQ4_XS: [23, 256, 136],
      I8: [24, 1, 1],
      I16: [25, 1, 2],
      I32: [26, 1, 4],
      I64: [27, 1, 8],
      F64: [28, 1, 8],
      IQ1_M: [29, 256, 56],
      BF16: [30, 1, 2],
      TQ1_0: [34, 256, 54],
      TQ2_0: [35, 256, 66],
      MXFP4: [39, 32, 17],
    };
    t.equal(GGML_TYPES.size, Object.keys(expected).length);
    for (const [name, [id, blockSize, typeSize]] of Object.entries(expected)) {
      const info = ggmlTypeByName(name)!;
      t.deepEqual([info.id, info.blockSize, info.typeSize], [id, blockSize, typeSize], name);
      t.equal(ggmlType(id), info);
    }
    for (const removed of [4, 5, 31, 32, 33, 36, 37, 38, 40]) t.equal(ggmlType(removed), undefined);
    t.equal(ggmlTypeByName('Q4_K_M'), undefined);
  });

  it('sizes whole blocks and refuses partial ones', (t) => {
    t.equal(ggmlByteLength(ggmlTypeByName('Q4_K')!, 512), 288);
    t.equal(ggmlByteLength(ggmlTypeByName('Q4_0')!, 48), null);
    t.equal(ggmlByteLength(ggmlTypeByName('F16')!, 3), 6);
  });
});

describe('fino:format/gguf — dequantize', () => {
  it('matches libggml bit for bit for every block type', async (t) => {
    for (const name of BLOCK_TYPES) {
      const info = ggmlTypeByName(name)!;
      const out = dequantize(info, makeBlocks(info, 16, 0x9e3779b9), 16 * info.blockSize);
      t.equal(await sha256(out), GOLDEN[name], name);
    }
  });

  it('decodes hand-built blocks in ggml element order', (t) => {
    // Q8_0: scale 0.5, then int8 values.
    const q8 = new Uint8Array(34);
    new DataView(q8.buffer).setUint16(0, 0x3800, true);
    q8[2] = 4;
    q8[3] = 0xfe; // -2
    const q8Out = dequantize('Q8_0', q8, 32);
    t.deepEqual([q8Out[0], q8Out[1], q8Out[2]], [2, -1, 0]);
    // Q4_0: low nibbles are elements 0..15, high nibbles 16..31, offset by 8.
    const q4 = new Uint8Array(18);
    new DataView(q4.buffer).setUint16(0, 0x3c00, true);
    q4[2] = 0xf0; // element 0 = 0 - 8, element 16 = 15 - 8
    const q4Out = dequantize('Q4_0', q4, 32);
    t.deepEqual([q4Out[0], q4Out[16], q4Out[1]], [-8, 7, -8]);
    // Q4_1: q * d + m.
    const q41 = new Uint8Array(20);
    new DataView(q41.buffer).setUint16(0, 0x4000, true); // d = 2
    new DataView(q41.buffer).setUint16(2, 0xbc00, true); // m = -1
    q41[4] = 0x31;
    const q41Out = dequantize('Q4_1', q41, 32);
    t.deepEqual([q41Out[0], q41Out[16]], [1, 5]);
  });

  it('decodes plain element types', (t) => {
    t.deepEqual([...dequantize('F32', bytesOf(new Float32Array([1.5, -0])), 2)], [1.5, -0]);
    t.deepEqual(
      [...dequantize('F16', bytesOf(new Uint16Array([0x3c00, 0x7c00, 0xc000])), 3)],
      [1, Infinity, -2],
    );
    t.deepEqual([...dequantize('BF16', bytesOf(new Uint16Array([0x3f80, 0xbfc0])), 2)], [1, -1.5]);
    t.ok(Number.isNaN(dequantize('F16', bytesOf(new Uint16Array([0x7e00])), 1)[0]));
    t.deepEqual([...dequantize('I8', bytesOf(new Int8Array([-3, 7])), 2)], [-3, 7]);
    t.deepEqual([...dequantize('I16', bytesOf(new Int16Array([-300])), 1)], [-300]);
    t.deepEqual([...dequantize('I32', bytesOf(new Int32Array([1 << 30])), 1)], [1 << 30]);
    t.deepEqual([...dequantize('I64', bytesOf(new BigInt64Array([-5n])), 1)], [-5]);
    t.deepEqual([...dequantize('F64', bytesOf(new Float64Array([0.1])), 1)], [Math.fround(0.1)]);
  });

  it('writes into an existing array at an offset', (t) => {
    const out = new Float32Array(40).fill(9);
    const block = new Uint8Array(34);
    new DataView(block.buffer).setUint16(0, 0x3c00, true);
    block[2] = 1;
    dequantizeInto('Q8_0', block, 32, out, 8);
    t.deepEqual([out[7], out[8], out[9], out[39]], [9, 1, 0, 0]);
    t.throws(() => dequantizeInto('Q8_0', block, 32, out, 9), RangeError);
  });

  it('refuses a negative, fractional, or non-numeric offset or element count', (t) => {
    const out = new Float32Array(40).fill(9);
    const block = new Uint8Array(34);
    new DataView(block.buffer).setUint16(0, 0x3c00, true);
    block[2] = 1;
    // A negative offset once passed the room check and dropped the writes
    // below index 0 while writing the rest to the wrong slots.
    for (const offset of [-8, -1, 1.5, NaN, Infinity]) {
      t.throws(
        () => dequantizeInto('Q8_0', block, 32, out, offset),
        /outOffset must be a non-negative integer/,
        String(offset),
      );
    }
    t.throws(() => dequantizeInto('Q8_0', block, 32, out, -8), RangeError);
    t.throws(() => dequantizeInto('F32', new Uint8Array(8), 2, out, -1), RangeError);
    for (const elements of [-32, 32.5, NaN]) {
      t.throws(
        () => dequantizeInto('Q8_0', block, elements, out),
        /elements must be a non-negative integer/,
        String(elements),
      );
    }
    t.ok(
      out.every((v) => v === 9),
      'nothing was written',
    );
    dequantizeInto('Q8_0', block, 0, out, 40);
    dequantizeInto('Q8_0', block, 32, out, 8);
    t.equal(out[8], 1);
  });

  it('refuses partial blocks, short input, and undecodable or unknown types', (t) => {
    t.throws(() => dequantize('Q4_0', new Uint8Array(18), 16), /whole number of Q4_0 blocks/);
    t.throws(() => dequantize('Q4_K', new Uint8Array(143), 256), /needs 144 bytes/);
    for (const name of ['Q8_1', 'IQ2_XXS', 'IQ3_S', 'TQ1_0', 'MXFP4']) {
      const info = ggmlTypeByName(name)!;
      t.equal(info.dequantizable, false, name);
      t.throws(
        () => dequantize(info, new Uint8Array(info.typeSize), info.blockSize),
        TypeError,
        name,
      );
    }
    t.throws(() => dequantize('Q4_K_M', new Uint8Array(0), 0), /unknown ggml type/);
  });
});

// libggml's own reference dequantization, when it is installed.
function openGgmlBase(): Record<
  string,
  (src: Uint8Array, out: Float32Array, n: bigint) => void
> | null {
  const candidates = [
    env.FINO_GGML_BASE_LIBRARY,
    ...(os === 'darwin'
      ? [
          'libggml-base.dylib',
          '/opt/homebrew/lib/libggml-base.dylib',
          '/usr/local/lib/libggml-base.dylib',
        ]
      : ['libggml-base.so', '/usr/local/lib/libggml-base.so', '/usr/lib/libggml-base.so']),
  ].filter((path): path is string => !!path);
  const symbols = Object.fromEntries(
    BLOCK_TYPES.map((name) => [
      `dequantize_row_${name.toLowerCase().replace('_k', '_K')}`,
      { parameters: ['buffer', 'buffer', 'i64'], result: 'void' } as const,
    ]),
  );
  for (const path of candidates) {
    try {
      return dlopen(path, symbols).symbols as never;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}
const ggmlBase = openGgmlBase();

describe('fino:format/gguf — against libggml', () => {
  it(
    'matches dequantize_row_* on many random blocks',
    { skip: ggmlBase ? false : 'libggml-base is not available' },
    (t) => {
      for (const name of BLOCK_TYPES) {
        const info = ggmlTypeByName(name)!;
        const fn = ggmlBase![`dequantize_row_${name.toLowerCase().replace('_k', '_K')}`]!;
        for (let seed = 1; seed <= 32; seed++) {
          const src = makeBlocks(info, 8, seed * 7919);
          const want = new Float32Array(8 * info.blockSize);
          fn(src, want, BigInt(want.length));
          const got = dequantize(info, src, want.length);
          t.deepEqual(
            new Uint32Array(got.buffer),
            new Uint32Array(want.buffer),
            `${name} seed ${seed}`,
          );
        }
      }
    },
  );
});

const ALL_SCALARS: Record<string, GgufEntryInput> = {
  'test.u8': { type: 'u8', value: 255 },
  'test.i8': { type: 'i8', value: -128 },
  'test.u16': { type: 'u16', value: 65535 },
  'test.i16': { type: 'i16', value: -32768 },
  'test.u32': { type: 'u32', value: 0xffffffff },
  'test.i32': { type: 'i32', value: -1 },
  'test.f32': { type: 'f32', value: 0.5 },
  'test.bool': { type: 'bool', value: true },
  'test.string': { type: 'string', value: 'héllo ▁world' },
  'test.u64': { type: 'u64', value: 2n ** 64n - 1n },
  'test.i64': { type: 'i64', value: -(2n ** 63n) },
  'test.f64': { type: 'f64', value: 0.1 },
};

function sampleFile(alignment?: number): Uint8Array {
  const q8 = makeBlocks(ggmlTypeByName('Q8_0')!, 2, 3);
  return writeGguf(
    {
      'general.architecture': { type: 'string', value: 'llama' },
      ...(alignment ? { 'general.alignment': { type: 'u32', value: alignment } as const } : {}),
      ...ALL_SCALARS,
      'test.tokens': { type: 'array', itemType: 'string', value: ['<s>', '▁a', ''] },
      'test.scores': { type: 'array', itemType: 'f32', value: new Float32Array([-1, 0.25]) },
      'test.types': { type: 'array', itemType: 'i32', value: [1, -2, 3] },
      'test.flags': { type: 'array', itemType: 'bool', value: [true, false] },
      'test.big': { type: 'array', itemType: 'u64', value: [1n, 2n] },
    },
    [
      { name: 'norm.weight', dims: [3], type: 'F32', data: bytesOf(new Float32Array([1, 2, 3])) },
      { name: 'blk.0.attn_q.weight', dims: [32, 2], type: 'Q8_0', data: q8 },
      {
        name: 'half',
        dims: [5],
        type: 'F16',
        data: bytesOf(new Uint16Array([0x3c00, 0, 0, 0, 0xbc00])),
      },
    ],
  );
}

describe('fino:format/gguf — write and parse', () => {
  it('round-trips every metadata type and tensor layout', async (t) => {
    const file = parseGguf(sampleFile());
    t.equal(file.version, 3);
    t.equal(file.alignment, 32);
    t.equal(file.dataStart % 32, 0);
    for (const [key, entry] of Object.entries(ALL_SCALARS)) {
      t.deepEqual(file.metadata.get(key), entry.value, key);
      t.equal(file.entries.find((e) => e.key === key)!.type, entry.type, key);
    }
    t.deepEqual(file.metadata.get('test.tokens'), ['<s>', '▁a', '']);
    t.deepEqual([...(file.metadata.get('test.scores') as Float32Array)], [-1, 0.25]);
    t.ok(file.metadata.get('test.types') instanceof Int32Array);
    t.deepEqual([...(file.metadata.get('test.types') as Int32Array)], [1, -2, 3]);
    t.deepEqual(file.metadata.get('test.flags'), [true, false]);
    t.deepEqual([...(file.metadata.get('test.big') as BigUint64Array)], [1n, 2n]);
    t.equal(file.entries.find((e) => e.key === 'test.flags')!.itemType, 'bool');
    t.deepEqual(file.entries.map((e) => e.key).slice(0, 2), ['general.architecture', 'test.u8']);

    t.deepEqual(
      file.tensors.map((x) => x.name),
      ['norm.weight', 'blk.0.attn_q.weight', 'half'],
    );
    const q = file.tensor('blk.0.attn_q.weight')!;
    t.deepEqual(q.dims, [32, 2]);
    t.deepEqual(q.shape, [2, 32]);
    t.equal(q.type.name, 'Q8_0');
    t.equal(q.elements, 64);
    t.equal(q.byteLength, 68);
    t.equal(q.dataOffset, 32); // norm's 12 bytes padded to 32
    t.equal(file.tensor('half')!.dataOffset, 128); // 32 + 68 padded to 128
    t.deepEqual([...(await file.readTensorF32('norm.weight'))], [1, 2, 3]);
    t.deepEqual(await file.readTensor(q), makeBlocks(ggmlTypeByName('Q8_0')!, 2, 3));
    t.deepEqual([...(await file.readTensorF32('half'))], [1, 0, 0, 0, -1]);
    t.equal(file.tensor('missing'), undefined);
  });

  it('honours general.alignment and writes the same bytes every time', (t) => {
    const file = parseGguf(sampleFile(64));
    t.equal(file.alignment, 64);
    t.equal(file.dataStart % 64, 0);
    t.equal(file.tensor('blk.0.attn_q.weight')!.dataOffset, 64);
    t.deepEqual(sampleFile(64), sampleFile(64));
  });

  it('reads a version 2 header', (t) => {
    const bytes = sampleFile();
    new DataView(bytes.buffer).setUint32(4, 2, true);
    t.equal(parseGguf(bytes).version, 2);
  });

  it('accepts entries as an ordered list', (t) => {
    const bytes = writeGguf([
      ['b', { type: 'u8', value: 1 }],
      ['a', { type: 'u8', value: 2 }],
    ]);
    t.deepEqual(
      parseGguf(bytes).entries.map((e) => e.key),
      ['b', 'a'],
    );
  });

  it('decodes invalid UTF-8 in string values with replacement', (t) => {
    const bytes = writeGguf({ k: { type: 'string', value: 'ab' } });
    bytes[bytes.lastIndexOf(0x62)] = 0xff; // the b of ab
    t.equal(parseGguf(bytes).metadata.get('k'), 'a�');
  });

  it('refuses values that do not fit their type, and mismatched tensors', (t) => {
    t.throws(() => writeGguf({ k: { type: 'u8', value: 256 } }), TypeError);
    t.throws(() => writeGguf({ k: { type: 'i32', value: 1.5 } }), TypeError);
    t.throws(() => writeGguf({ k: { type: 'string', value: 1 } }), TypeError);
    t.throws(() => writeGguf({ k: { type: 'bool', value: 1 } }), TypeError);
    t.throws(() => writeGguf({ k: { type: 'array', itemType: 'u16', value: [70000] } }), TypeError);
    t.throws(
      () => writeGguf({}, [{ name: 'w', dims: [32], type: 'Q8_0', data: new Uint8Array(33) }]),
      /33 bytes/,
    );
    t.throws(
      () => writeGguf({}, [{ name: 'w', dims: [16], type: 'Q8_0', data: new Uint8Array(17) }]),
      /not a whole number of Q8_0 blocks/,
    );
    t.throws(
      () => writeGguf({}, [{ name: 'w', dims: [1], type: 'Q9', data: new Uint8Array(1) }]),
      /unknown ggml type/,
    );
  });
});

describe("fino:format/gguf — the writer applies the reader's rules", () => {
  const tensor = (name: string, dims: number[], type = 'F32', bytes?: number) => ({
    name,
    dims,
    type,
    data: new Uint8Array(
      bytes ??
        ggmlByteLength(
          ggmlTypeByName(type)!,
          dims.reduce((a, b) => a * b, 1),
        ) ??
        0,
    ),
  });

  it('refuses rows that are not whole blocks even when the total is', (t) => {
    // 16 x 2 Q4_0 values are one 32-value block in total, but each row is half a block.
    t.throws(
      () => writeGguf({}, [tensor('w', [16, 2], 'Q4_0', 18)]),
      /tensor 'w' has a row of 16 elements, not a whole number of Q4_0 blocks of 32/,
    );
    t.throws(() => writeGguf({}, [tensor('w', [16, 2], 'Q4_0', 18)]), TypeError);
    t.equal(parseGguf(writeGguf({}, [tensor('w', [32, 2], 'Q4_0')])).tensors[0]!.byteLength, 36);
  });

  it('refuses a general.alignment that is not a u32 power of two', (t) => {
    const message = /general\.alignment must be a u32 power of two/;
    t.throws(() => writeGguf({ 'general.alignment': { type: 'u8', value: 64 } }), message);
    t.throws(() => writeGguf({ 'general.alignment': { type: 'u64', value: 64n } }), message);
    t.throws(() => writeGguf({ 'general.alignment': { type: 'u32', value: 0 } }), message);
    t.throws(() => writeGguf({ 'general.alignment': { type: 'u32', value: 48 } }), message);
    t.throws(
      () => writeGguf({ 'general.alignment': { type: 'array', itemType: 'u32', value: [64] } }),
      message,
    );
    t.throws(() => writeGguf({ 'general.alignment': { type: 'u32', value: 2 ** 32 } }), TypeError);
    t.equal(
      parseGguf(writeGguf({ 'general.alignment': { type: 'u32', value: 1 } }, [tensor('w', [3])]))
        .alignment,
      1,
    );
  });

  it('refuses empty, duplicate, and ill-formed keys and unknown value types', (t) => {
    t.throws(() => writeGguf({ '': { type: 'u8', value: 1 } }), /empty metadata key/);
    t.throws(
      () =>
        writeGguf([
          ['k', { type: 'u8', value: 1 }],
          ['k', { type: 'u8', value: 2 }],
        ]),
      /duplicate metadata key 'k'/,
    );
    t.throws(() => writeGguf({ ['a\uD800']: { type: 'u8', value: 1 } }), /lone UTF-16 surrogate/);
    t.throws(
      () => writeGguf({ k: { type: 'string', value: 'x\uDC00' } }),
      /k contains a lone UTF-16 surrogate/,
    );
    t.throws(
      () => writeGguf({ k: { type: 'array', itemType: 'string', value: ['ok', '\uD800'] } }),
      /k\[1\] contains a lone UTF-16 surrogate/,
    );
    t.throws(
      () => writeGguf({ k: { type: 'u128', value: 1 } as unknown as GgufEntryInput }),
      /metadata 'k' has unknown value type u128/,
    );
    t.throws(
      () =>
        writeGguf({
          k: { type: 'array', itemType: 'u128', value: [1] } as unknown as GgufEntryInput,
        }),
      /metadata 'k' element has unknown value type u128/,
    );
  });

  it('refuses 64-bit values that would wrap', (t) => {
    t.throws(() => writeGguf({ k: { type: 'u64', value: -1n } }), /not a valid u64/);
    t.throws(() => writeGguf({ k: { type: 'u64', value: 2n ** 64n } }), /not a valid u64/);
    t.throws(() => writeGguf({ k: { type: 'i64', value: 2n ** 63n } }), /not a valid i64/);
    t.throws(
      () => writeGguf({ k: { type: 'array', itemType: 'i64', value: [-(2n ** 63n) - 1n] } }),
      /not a valid i64/,
    );
    const file = parseGguf(
      writeGguf({
        a: { type: 'u64', value: 2n ** 64n - 1n },
        b: { type: 'i64', value: -(2n ** 63n) },
      }),
    );
    t.equal(file.metadata.get('a'), 2n ** 64n - 1n);
    t.equal(file.metadata.get('b'), -(2n ** 63n));
  });

  it('refuses finite f32 values that would round to an infinity', (t) => {
    t.throws(() => writeGguf({ k: { type: 'f32', value: 1e40 } }), /k: 1e\+40 is not a valid f32/);
    t.throws(() => writeGguf({ k: { type: 'f32', value: -1e39 } }), /not a valid f32/);
    t.throws(
      () => writeGguf({ k: { type: 'array', itemType: 'f32', value: [1, 3.5e38] } }),
      /not a valid f32/,
    );
    // The largest f32, a value that rounds down to it, the non-finite values,
    // and f64's wider range all read back as written.
    const max = 3.4028234663852886e38;
    const file = parseGguf(
      writeGguf({
        a: { type: 'f32', value: max },
        b: { type: 'f32', value: 3.40282350e38 },
        c: { type: 'array', itemType: 'f32', value: [Infinity, -Infinity, NaN] },
        d: { type: 'f64', value: 1e300 },
      }),
    );
    t.equal(file.metadata.get('a'), max);
    t.equal(file.metadata.get('b'), max);
    const c = file.metadata.get('c') as ArrayLike<number>;
    t.deepEqual([c[0], c[1], Number.isNaN(c[2])], [Infinity, -Infinity, true]);
    t.equal(file.metadata.get('d'), 1e300);
  });

  it('refuses long, duplicate, and ill-formed tensor names', (t) => {
    t.throws(() => writeGguf({}, [tensor('x'.repeat(64), [1])]), /longer than 63 bytes/);
    // 32 two-byte characters are 64 UTF-8 bytes.
    t.throws(() => writeGguf({}, [tensor('é'.repeat(32), [1])]), /longer than 63 bytes/);
    t.equal(parseGguf(writeGguf({}, [tensor('x'.repeat(63), [1])])).tensors[0]!.name.length, 63);
    t.throws(() => writeGguf({}, [tensor('w', [1]), tensor('w', [1])]), /duplicate tensor 'w'/);
    t.throws(() => writeGguf({}, [tensor('w\uD800', [1])]), /lone UTF-16 surrogate/);
  });

  it('refuses dimension counts and dimensions the reader refuses', (t) => {
    t.throws(() => writeGguf({}, [tensor('w', [], 'F32', 4)]), /0 dimensions; GGUF allows 1 to 4/);
    t.throws(() => writeGguf({}, [tensor('w', [1, 1, 1, 1, 1])]), /5 dimensions/);
    for (const dim of [-1, 1.5, NaN, 2 ** 53]) {
      t.throws(
        () => writeGguf({}, [tensor('w', [dim], 'F32', 4)]),
        /tensor 'w' has dimension .*; dimensions are non-negative safe integers/,
        String(dim),
      );
    }
    t.throws(
      () => writeGguf({}, [tensor('w', [2 ** 26, 2 ** 26, 2 ** 26], 'F32', 0)]),
      /tensor 'w' has too many elements/,
    );
    // The reader accepts an empty dimension, so the writer does too.
    t.deepEqual(parseGguf(writeGguf({}, [tensor('w', [4, 0])])).tensors[0]!.dims, [4, 0]);
  });

  it('round-trips what it writes and refuses what the reader refuses, with its message', (t) => {
    // Random specs, some with a defect the reader checks, are written twice:
    // by writeGguf, and by an unchecked encoder that lays out the same bytes.
    // The writer must succeed exactly when the reader accepts the unchecked
    // bytes; on success its file must read back as specified, and on failure
    // both must report the same problem.
    const random = mulberry32(0x6775_6675);
    let accepted = 0;
    let refused = 0;
    for (let i = 0; i < 400; i++) {
      const spec = randomSpec(random);
      let written: Uint8Array | undefined;
      let writerError: Error | undefined;
      try {
        written = writeGguf(spec.entries, spec.tensors);
      } catch (error) {
        writerError = error as Error;
      }
      let readerError: Error | undefined;
      try {
        parseGguf(encodeUnchecked(spec));
      } catch (error) {
        readerError = error as Error;
      }
      const label = `spec ${i}: ${JSON.stringify(describeSpec(spec))}`;
      if (readerError) {
        refused++;
        t.ok(readerError instanceof GgufError, label);
        t.ok(writerError instanceof TypeError, label);
        t.equal(writerError?.message, readerError.message.replace(/ \(at byte \d+\)$/, ''), label);
        continue;
      }
      accepted++;
      t.equal(writerError, undefined, label);
      if (!written) continue;
      t.deepEqual(written, encodeUnchecked(spec), `${label}: same bytes`);
      const file = parseGguf(written);
      t.deepEqual(
        file.entries.map((e) => [e.key, e.type, e.itemType, plain(e.value)]),
        spec.entries.map(([key, e]) => [
          key,
          e.type,
          e.type === 'array' ? e.itemType : undefined,
          plain(expectedValue(e)),
        ]),
        label,
      );
      t.deepEqual(
        file.tensors.map((x) => [x.name, x.dims, x.type.name, x.byteLength]),
        spec.tensors.map((x) => [x.name, x.dims, x.type, x.data.byteLength]),
        label,
      );
    }
    t.ok(accepted > 100, `${accepted} accepted`);
    t.ok(refused > 100, `${refused} refused`);
  });
});

type Spec = {
  entries: [string, GgufEntryInput][];
  tensors: { name: string; dims: number[]; type: string; data: Uint8Array }[];
};

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 2 ** 32;
  };
}

function randomSpec(random: () => number): Spec {
  const int = (n: number) => Math.floor(random() * n);
  const pick = <T>(values: readonly T[]): T => values[int(values.length)]!;
  const chance = (p: number) => random() < p;
  const entries: Spec['entries'] = [];
  const entryCount = int(4);
  for (let i = 0; i < entryCount; i++) {
    let key = `k.${i}`;
    if (chance(0.05)) key = '';
    else if (entries.length > 0 && chance(0.05)) key = entries[int(entries.length)]![0];
    entries.push([key, randomEntry(int, pick)]);
  }
  if (chance(0.3)) {
    const type = pick(['u8', 'u32', 'u32', 'u32', 'u64'] as const);
    const value = pick([0, 1, 3, 16, 48, 64]);
    const entry: GgufEntryInput = type === 'u64' ? { type, value: BigInt(value) } : { type, value };
    entries.splice(int(entries.length + 1), 0, ['general.alignment', entry]);
  }
  const tensors: Spec['tensors'] = [];
  const tensorCount = int(4);
  for (let i = 0; i < tensorCount; i++) {
    const type = pick(['F32', 'F16', 'Q4_0', 'Q8_0', 'Q4_K']);
    const block = ggmlTypeByName(type)!.blockSize;
    let name = `t.${i}`;
    if (chance(0.05)) name = 'x'.repeat(pick([63, 64]));
    else if (chance(0.03)) name = 'é'.repeat(32);
    else if (tensors.length > 0 && chance(0.05)) name = tensors[int(tensors.length)]!.name;
    const rank = chance(0.05) ? pick([0, 5]) : 1 + int(4);
    const dims: number[] = [];
    for (let d = 0; d < rank; d++) dims.push(d === 0 ? block * (1 + int(3)) : int(4));
    if (rank > 0 && block > 1 && chance(0.1)) dims[0] = block / 2;
    if (chance(0.03)) dims.splice(0, dims.length, 2 ** 26, 2 ** 26, 2 ** 26);
    const elements = dims.reduce((a, b) => a * b, 1);
    const length = Number.isSafeInteger(elements)
      ? (ggmlByteLength(ggmlTypeByName(type)!, elements) ?? 0)
      : 0;
    const data = new Uint8Array(length);
    for (let b = 0; b < length; b++) data[b] = int(256);
    tensors.push({ name, dims, type, data });
  }
  return { entries, tensors };
}

function randomEntry(int: (n: number) => number, pick: <T>(v: readonly T[]) => T): GgufEntryInput {
  switch (int(8)) {
    case 0:
      return { type: 'u8', value: int(256) };
    case 1:
      return { type: 'u32', value: int(2 ** 32) };
    case 2:
      return { type: 'i64', value: BigInt(int(2 ** 32)) * BigInt(int(2 ** 31)) - 2n ** 62n };
    case 3:
      return { type: 'f32', value: int(1000) / 7 };
    case 4:
      return { type: 'bool', value: int(2) === 1 };
    case 5:
      return { type: 'string', value: pick(['', 'llama', 'é▁<s>', '🦙']) };
    case 6:
      return { type: 'array', itemType: 'i32', value: [int(100) - 50, int(100)] };
    default:
      return { type: 'array', itemType: 'string', value: ['a', pick(['', 'b', '▁c'])] };
  }
}

const VALUE_TYPE_IDS: Record<string, number> = {
  u8: 0,
  u32: 4,
  i32: 5,
  f32: 6,
  bool: 7,
  string: 8,
  array: 9,
  u64: 10,
  i64: 11,
};

// Writes a spec with no checks at all, laying out tensors as the reader expects.
function encodeUnchecked(spec: Spec): Uint8Array {
  const raw = new Raw(3, spec.tensors.length, spec.entries.length);
  const scalar = (type: string, value: unknown) => {
    switch (type) {
      case 'u8':
      case 'bool':
        return raw.u8(Number(value));
      case 'u32':
        return raw.u32(value as number);
      case 'i32':
        return raw.w.writeInt32(value as number, true);
      case 'f32':
        return raw.w.writeFloat32(value as number, true);
      case 'u64':
        return raw.u64(value as bigint);
      case 'i64':
        return raw.w.writeBigInt64(value as bigint, true);
      case 'string':
        return raw.str(value as string);
    }
    throw new Error(`no encoding for ${type}`);
  };
  let alignment = 32;
  for (const [key, entry] of spec.entries) {
    raw.str(key).u32(VALUE_TYPE_IDS[entry.type]!);
    if (entry.type === 'array') {
      const values = entry.value as ArrayLike<unknown>;
      raw.u32(VALUE_TYPE_IDS[entry.itemType]!).u64(values.length);
      for (let i = 0; i < values.length; i++) scalar(entry.itemType, values[i]);
    } else {
      scalar(entry.type, entry.value);
      const value = entry.value as number;
      if (key === 'general.alignment' && entry.type === 'u32' && value > 0) alignment = value;
    }
  }
  const align = (n: number) => Math.ceil(n / alignment) * alignment;
  let offset = 0;
  for (const tensor of spec.tensors) {
    raw.tensor(tensor.name, tensor.dims, ggmlTypeByName(tensor.type)!.id, offset);
    offset = align(offset + tensor.data.byteLength);
  }
  const pad = () => {
    while (raw.w.length % alignment !== 0) raw.u8(0);
  };
  pad();
  for (const tensor of spec.tensors) {
    raw.w.writeBytes(tensor.data);
    pad();
  }
  return raw.bytes();
}

function expectedValue(entry: GgufEntryInput): unknown {
  if (entry.type === 'f32') return Math.fround(entry.value as number);
  if (entry.type === 'u64' && typeof entry.value === 'number') return BigInt(entry.value);
  return entry.value;
}

function plain(value: unknown): unknown {
  return ArrayBuffer.isView(value) ? Array.from(value as unknown as ArrayLike<unknown>) : value;
}

function describeSpec(spec: Spec): unknown {
  return {
    entries: spec.entries.map(([key, e]) => [key.slice(0, 8), e.type]),
    tensors: spec.tensors.map((x) => [x.name.slice(0, 8), x.name.length, x.dims, x.type]),
  };
}

// A raw header builder for files the writer would never produce.
class Raw {
  readonly w = new ByteWriter();
  constructor(version = 3, tensors = 0, entries = 0) {
    this.w.writeUint32(0x46554747, true);
    this.w.writeUint32(version, true);
    this.w.writeBigUint64(BigInt(tensors), true);
    this.w.writeBigUint64(BigInt(entries), true);
  }
  str(value: string | Uint8Array): this {
    const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
    this.w.writeBigUint64(BigInt(bytes.byteLength), true);
    this.w.writeBytes(bytes);
    return this;
  }
  u32(value: number): this {
    this.w.writeUint32(value, true);
    return this;
  }
  u64(value: number | bigint): this {
    this.w.writeBigUint64(BigInt(value), true);
    return this;
  }
  u8(value: number): this {
    this.w.writeUint8(value);
    return this;
  }
  tensor(name: string, dims: number[], type: number, offset: number): this {
    this.str(name).u32(dims.length);
    for (const dim of dims) this.u64(dim);
    return this.u32(type).u64(offset);
  }
  bytes(padTo = 0): Uint8Array {
    const out = new Uint8Array(Math.max(this.w.length, padTo));
    out.set(this.w.bytes());
    return out;
  }
}

describe('fino:format/gguf — refuses malformed files', () => {
  const refuses = (
    t: { throws: (fn: () => unknown, re: RegExp) => void },
    bytes: Uint8Array,
    re: RegExp,
  ) => t.throws(() => parseGguf(bytes), re);

  it('refuses a bad magic, version 1, a big-endian file, and unknown versions', (t) => {
    const bytes = new Raw().bytes();
    bytes[0] = 0x47 ^ 1;
    refuses(t, bytes, /bad magic/);
    refuses(t, new Raw(1).bytes(), /version 1 is not supported/);
    refuses(t, new Raw(0x03000000).bytes(), /big-endian/);
    refuses(t, new Raw(4).bytes(), /unsupported GGUF version 4/);
    t.throws(() => parseGguf(new Uint8Array(6)), GgufError);
  });

  it('refuses counts and lengths larger than the file', (t) => {
    refuses(t, new Raw(3, 0, 1_000_000).bytes(), /metadata claims/);
    refuses(t, new Raw(3, 1_000_000, 0).bytes(), /tensor directory claims/);
    refuses(t, new Raw(3, 0, 1).u64(1 << 30).bytes(64), /metadata key claims/);
    refuses(
      t,
      new Raw(3, 0, 1)
        .str('k')
        .u32(9)
        .u32(4)
        .u64(1 << 30)
        .bytes(64),
      /claims/,
    );
    refuses(t, new Raw(3, 0, 1).u64(2n ** 60n).bytes(64), /too large/);
  });

  it('reports a truncated header as truncated', (t) => {
    refuses(t, new Raw(3, 0, 1).str('k').u32(4).bytes(), /truncated GGUF header/);
  });

  it('refuses duplicate, empty, and non-UTF-8 keys', (t) => {
    refuses(
      t,
      new Raw(3, 0, 2).str('k').u32(0).u8(1).str('k').u32(0).u8(2).bytes(),
      /duplicate metadata key 'k'/,
    );
    refuses(t, new Raw(3, 0, 1).str('').u32(0).u8(1).bytes(64), /empty metadata key/);
    refuses(t, new Raw(3, 0, 1).str(Uint8Array.of(0xc3)).u32(0).u8(1).bytes(64), /not valid UTF-8/);
  });

  it('refuses unknown value types, arrays of arrays, and bools other than 0 or 1', (t) => {
    refuses(t, new Raw(3, 0, 1).str('k').u32(13).u8(0).bytes(64), /unknown value type 13/);
    refuses(t, new Raw(3, 0, 1).str('k').u32(9).u32(9).u64(0).bytes(64), /array of arrays/);
    refuses(t, new Raw(3, 0, 1).str('k').u32(7).u8(2).bytes(64), /bool holding 2/);
    refuses(t, new Raw(3, 0, 1).str('k').u32(9).u32(7).u64(1).u8(3).bytes(64), /bool holding 3/);
  });

  it('refuses a general.alignment that is not a u32 power of two', (t) => {
    refuses(t, new Raw(3, 0, 1).str('general.alignment').u32(4).u32(48).bytes(64), /power of two/);
    refuses(t, new Raw(3, 0, 1).str('general.alignment').u32(4).u32(0).bytes(64), /power of two/);
    refuses(t, new Raw(3, 0, 1).str('general.alignment').u32(10).u64(32).bytes(64), /power of two/);
  });

  it('refuses malformed tensor entries', (t) => {
    const long = 'x'.repeat(64);
    refuses(t, new Raw(3, 1).tensor(long, [4], 0, 0).bytes(256), /longer than 63 bytes/);
    refuses(
      t,
      new Raw(3, 2).tensor('w', [1], 0, 0).tensor('w', [1], 0, 32).bytes(256),
      /duplicate tensor 'w'/,
    );
    refuses(t, new Raw(3, 1).tensor('w', [], 0, 0).u64(0).bytes(256), /0 dimensions/);
    refuses(t, new Raw(3, 1).tensor('w', [1, 1, 1, 1, 1], 0, 0).bytes(256), /5 dimensions/);
    refuses(t, new Raw(3, 1).tensor('w', [1], 4, 0).bytes(256), /unknown ggml type 4/);
    refuses(t, new Raw(3, 1).tensor('w', [1], 40, 0).bytes(256), /unknown ggml type 40/);
    refuses(
      t,
      new Raw(3, 1).tensor('w', [16], 8, 0).bytes(256),
      /not a whole number of Q8_0 blocks/,
    );
    refuses(
      t,
      new Raw(3, 1).tensor('w', [2 ** 26, 2 ** 26, 2 ** 26], 0, 0).bytes(256),
      /too many elements/,
    );
  });

  it('refuses tensors that are out of order, overlapping, or past the end of the file', (t) => {
    refuses(t, new Raw(3, 1).tensor('w', [4], 0, 32).bytes(256), /offset 32, expected 0/);
    refuses(
      t,
      new Raw(3, 2).tensor('a', [4], 0, 0).tensor('b', [4], 0, 16).bytes(256),
      /offset 16, expected 32/,
    );
    refuses(t, new Raw(3, 1).tensor('w', [1024], 0, 0).bytes(256), /past the end of the file/);
  });
});

describe('fino:format/gguf — openGguf', () => {
  it('reads the header and tensors through a FileSystem', async (t) => {
    const fs = new MemoryFileSystem({ '/m.gguf': sampleFile() });
    const file = await openGguf('/m.gguf', { fs });
    t.equal(file.metadata.get('general.architecture'), 'llama');
    t.equal(file.size, sampleFile().byteLength);
    const into = new Uint8Array(100).fill(7);
    const out = await file.readTensor('blk.0.attn_q.weight', into);
    t.equal(out, into);
    t.deepEqual(into.subarray(0, 68), makeBlocks(ggmlTypeByName('Q8_0')!, 2, 3));
    t.equal(into[68], 7);
    await t.rejects(() => file.readTensor('half', new Uint8Array(9)), /needs 10 bytes/);
    await t.rejects(() => file.readTensor('nope'), RangeError);
    await t.rejects(() => file.readTensor(parseGguf(sampleFile()).tensors[0]!), /no tensor/);
    t.equal(file.closed, false);
    await file.close();
    await file.close();
    t.equal(file.closed, true);
    await t.rejects(() => file.readTensor('half'), /closed/);
  });

  it('grows its reads until a large header is complete', async (t) => {
    // About 3 MiB of vocabulary: several reads past the first megabyte.
    const tokens = Array.from({ length: 150_000 }, (_, i) => `tok${i}`.padEnd(12, '_'));
    const bytes = writeGguf(
      { 'tokenizer.ggml.tokens': { type: 'array', itemType: 'string', value: tokens } },
      [{ name: 'w', dims: [2], type: 'F32', data: bytesOf(new Float32Array([4, 5])) }],
    );
    const fs = new MemoryFileSystem({ '/big.gguf': bytes });
    await using file = await openGguf('/big.gguf', { fs });
    t.equal((file.metadata.get('tokenizer.ggml.tokens') as string[]).length, 150_000);
    t.deepEqual([...(await file.readTensorF32('w'))], [4, 5]);
    await t.rejects(
      () => openGguf('/big.gguf', { fs, maxHeaderBytes: 1 << 20 }),
      /longer than the 1048576-byte limit/,
    );
    t.equal(DEFAULT_MAX_HEADER_BYTES, 256 * 1024 * 1024);
  });

  it('refuses a malformed file and an invalid limit', async (t) => {
    const fs = new MemoryFileSystem({ '/bad.gguf': new Raw(1).bytes() });
    await t.rejects(() => openGguf('/bad.gguf', { fs }), GgufError);
    await t.rejects(() => openGguf('/bad.gguf', { fs, maxHeaderBytes: 3 }), RangeError);
    await t.rejects(() => openGguf('/missing.gguf', { fs }));
  });

  it('reports a tensor truncated after the header was read', async (t) => {
    const bytes = sampleFile();
    const fs = new MemoryFileSystem({ '/m.gguf': bytes });
    const file = await openGguf('/m.gguf', { fs });
    await fs.writeFile('/m.gguf', bytes.subarray(0, file.dataStart + 40));
    await t.rejects(() => file.readTensor('blk.0.attn_q.weight'), /truncated/);
    await file.close();
  });
});
