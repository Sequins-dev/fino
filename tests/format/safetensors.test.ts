/**
 * Tests for fino:format/safetensors — pure binary safetensors codec.
 */
import { describe, it } from 'fino:test/test';
import {
  DEFAULT_MAX_HEADER_BYTES,
  METADATA_KEY,
  PREFIX_BYTES,
  SAFETENSORS_DTYPE_BITS,
  SafetensorsError,
  checkFileSize,
  headerLength,
  isSafetensorsDType,
  layout,
  parseHeader,
  parseSafetensors,
  safetensorsByteSize,
  safetensorsDTypeBits,
  writeSafetensors,
  type SafetensorsDType,
} from 'fino:format/safetensors';
import { SafetensorsError as TensorIoSafetensorsError } from 'fino:tensor/io';

const enc = new TextEncoder();

function rawFile(header: string | object, data: Uint8Array | number[] = []): Uint8Array {
  const json = enc.encode(typeof header === 'string' ? header : JSON.stringify(header));
  const payload = Uint8Array.from(data);
  const out = new Uint8Array(PREFIX_BYTES + json.byteLength + payload.byteLength);
  new DataView(out.buffer).setBigUint64(0, BigInt(json.byteLength), true);
  out.set(json, PREFIX_BYTES);
  out.set(payload, PREFIX_BYTES + json.byteLength);
  return out;
}

describe('fino:format/safetensors', () => {
  it('shares SafetensorsError identity with fino:tensor/io', (t) => {
    t.equal(SafetensorsError, TensorIoSafetensorsError);
  });

  it('round-trips both tensor and non-tensor safetensors dtypes with 8-byte alignment', (t) => {
    const specs: { name: string; dtype: SafetensorsDType; shape: number[]; data: Uint8Array }[] = [
      { name: 'fp8_e4m3', dtype: 'F8_E4M3', shape: [4], data: Uint8Array.of(1, 2, 3, 4) },
      { name: 'fp8_e5m2', dtype: 'F8_E5M2', shape: [2], data: Uint8Array.of(5, 6) },
      { name: 'i8', dtype: 'I8', shape: [3], data: Uint8Array.of(0xff, 0x00, 0x7f) },
      { name: 'u16', dtype: 'U16', shape: [2], data: Uint8Array.of(1, 0, 2, 0) },
      { name: 'u32', dtype: 'U32', shape: [1], data: Uint8Array.of(4, 3, 2, 1) },
      { name: 'c64', dtype: 'C64', shape: [1], data: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8) },
      {
        name: 'f32',
        dtype: 'F32',
        shape: [2],
        data: new Uint8Array(new Float32Array([1.5, -2.5]).buffer),
      },
      { name: 'bf16', dtype: 'BF16', shape: [1], data: Uint8Array.of(0x80, 0x3f) },
      { name: 'f4_packed', dtype: 'F4', shape: [2, 2], data: Uint8Array.of(0x12, 0x34) },
      { name: 'f6_packed', dtype: 'F6_E2M3', shape: [4], data: Uint8Array.of(0xaa, 0xbb, 0xcc) },
      { name: 'empty', dtype: 'F16', shape: [0, 3], data: new Uint8Array(0) },
    ];

    const bytes = writeSafetensors(specs, { format: 'pt', version: '1' });
    const parsed = parseSafetensors(bytes);

    t.equal(parsed.dataStart % 8, 0, 'data section is 8-byte aligned');
    t.deepEqual(parsed.metadata, { format: 'pt', version: '1' });
    t.equal(parsed.entries.length, specs.length);

    // Widest element widths (64-bit C64) come before 32-bit, 16-bit, 8-bit, and sub-byte.
    t.equal(parsed.entries[0]!.name, 'c64');
    t.equal(parsed.entries[0]!.begin, 0);

    for (const spec of specs) {
      const got = parsed.tensors.get(spec.name)!;
      t.ok(got, `tensor ${spec.name} present`);
      t.equal(got.dtype, spec.dtype);
      t.deepEqual(got.shape, spec.shape);
      t.deepEqual(Array.from(got.data), Array.from(spec.data));
    }

    // Writing again in reversed order yields byte-for-byte identical output.
    const reversed = writeSafetensors([...specs].reverse(), { format: 'pt', version: '1' });
    t.deepEqual(Array.from(reversed), Array.from(bytes));
  });

  it('validates dtypes, sub-byte shapes, limits, and malformed headers', (t) => {
    t.equal(isSafetensorsDType('F8_E4M3'), true);
    t.equal(isSafetensorsDType('C64'), true);
    t.equal(isSafetensorsDType('F17'), false);
    t.equal(safetensorsDTypeBits('C64'), 64);
    t.equal(SAFETENSORS_DTYPE_BITS.F4, 4);
    t.equal(safetensorsByteSize('F4', [4]), 2);
    t.throws(
      () => safetensorsByteSize('F4', [3]),
      (e: unknown) => e instanceof SafetensorsError && e.code === 'shape',
      'rejects sub-byte tensor not aligned to whole bytes',
    );
    t.throws(
      () => safetensorsDTypeBits('NOPE' as SafetensorsDType),
      (e: unknown) => e instanceof SafetensorsError && e.code === 'dtype',
    );

    // Malformed header / offset cases
    t.throws(
      () => parseSafetensors(new Uint8Array(4)),
      (e: unknown) => e instanceof SafetensorsError && e.code === 'truncated',
    );
    t.throws(
      () =>
        parseSafetensors(
          rawFile({ a: { dtype: 'F17', shape: [1], data_offsets: [0, 4] } }, [0, 0, 0, 0]),
        ),
      (e: unknown) => e instanceof SafetensorsError && e.code === 'dtype',
    );
    t.throws(
      () =>
        parseSafetensors(rawFile({ a: { dtype: 'U8', shape: [2], data_offsets: [0, 1] } }, [1])),
      (e: unknown) => e instanceof SafetensorsError && e.code === 'offsets',
    );
    t.throws(
      () =>
        parseSafetensors(
          rawFile(
            {
              a: { dtype: 'U8', shape: [2], data_offsets: [0, 2] },
              b: { dtype: 'U8', shape: [2], data_offsets: [1, 3] },
            },
            [0, 1, 2],
          ),
        ),
      (e: unknown) => e instanceof SafetensorsError && e.code === 'offsets',
    );
    t.throws(
      () =>
        parseSafetensors(rawFile({ a: { dtype: 'U8', shape: [1], data_offsets: [0, 1] } }, [1]), {
          maxRank: 0,
        }),
      (e: unknown) => e instanceof SafetensorsError && e.code === 'shape',
    );
    t.throws(
      () => checkFileSize(100, { maxBytes: 50 }),
      (e: unknown) => e instanceof SafetensorsError && e.code === 'limit',
    );

    const prefix = new Uint8Array(8);
    new DataView(prefix.buffer).setBigUint64(0, BigInt(DEFAULT_MAX_HEADER_BYTES + 1), true);
    t.throws(
      () => headerLength(prefix, DEFAULT_MAX_HEADER_BYTES + 16),
      (e: unknown) => e instanceof SafetensorsError && e.code === 'limit',
    );

    // Low-level layout + parseHeader round-trip
    const plan = layout([{ name: 'x', dtype: 'I8', shape: [3] }], { author: 'test' });
    const hdr = parseHeader(plan.header.subarray(PREFIX_BYTES), plan.byteLength);
    t.equal(hdr.entries[0]!.dtype, 'I8');
    t.equal(hdr.metadata.author, 'test');

    // Rejects mismatched payload length or reserved metadata name on write
    t.throws(
      () => writeSafetensors([{ name: 'x', dtype: 'U32', shape: [1], data: new Uint8Array(2) }]),
      (e: unknown) => e instanceof SafetensorsError && e.code === 'invalid',
    );
    t.throws(
      () =>
        writeSafetensors([
          { name: METADATA_KEY, dtype: 'U8', shape: [1], data: new Uint8Array(1) },
        ]),
      (e: unknown) => e instanceof SafetensorsError && e.code === 'invalid',
    );
  });
});
