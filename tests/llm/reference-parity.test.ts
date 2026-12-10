/**
 * Logit parity with llama.cpp and Hugging Face transformers on committed
 * tiny models (see fixtures/models/README.md): every family the llama
 * runtime claims, as F32 and Q8_0 GGUFs, on the reference device and on
 * cpu-simd, at all twelve positions of one teacher-forced sequence.
 *
 * Errors are `max |Δ| / (max − min)` over every position, the measure the
 * fixture README reports for llama.cpp against transformers (at most 9.3e-4
 * for F32, 5.7e-2 for Q8_0).
 *
 * - Position 0 attends to one key, so its logits involve no attention
 *   arithmetic beyond the f16 rounding of the value both engines cache. There
 *   the engine must match llama.cpp to 1e-5 for F32 on both devices and for
 *   Q8_0 on cpu-simd, whose activation quantization is ggml's (Gemma, whose
 *   GELU ggml takes from a binary16 table, to 5e-4).
 * - Later positions differ from llama.cpp by its flash attention, which
 *   accumulates the weighted values in f16 one key at a time; the engine
 *   accumulates in f32. With Q8_0 weights each such difference can move an
 *   activation across a quantization step, hence the wider Q8_0 bound.
 * - Top-1: wherever the reference's best logit leads its runner-up by more
 *   than twice the absolute tolerance, the engine picks the same token; at a
 *   nearer tie, each engine's choice must be within that margin of the
 *   other's under both sets of logits.
 */
import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { parseGguf } from 'fino:format/gguf';
import { DecoderModel as LlamaModel } from 'internal:llm/decoder';
import type { DeviceBackend } from 'internal:tensor/backend';
import { CpuSimdBackend } from 'internal:tensor/cpu-simd';
import { ReferenceBackend } from 'internal:tensor/reference';

const FIXTURES = new URL('./fixtures/models', import.meta.url).pathname;
const FAMILIES = ['llama', 'llama-tied', 'mistral', 'qwen2', 'qwen3', 'gemma'] as const;
const VOCAB = 128;

async function readFixture(name: string): Promise<Uint8Array> {
  const file = await new DiskFileSystem().open(`${FIXTURES}/${name}`, 'r');
  try {
    return await file.bytes();
  } finally {
    await file.close();
  }
}

const decoder = new TextDecoder();
const llamacpp = JSON.parse(decoder.decode(await readFixture('llamacpp-reference.json'))) as Record<
  string,
  number[][]
>;
const transformers = JSON.parse(
  decoder.decode(await readFixture('transformers-reference.json')),
) as {
  ids: number[];
  models: Record<string, { logits: number[][] }>;
};

type Quant = 'f32' | 'q8_0';
type Device = 'reference' | 'cpu-simd';

/** Relative tolerances by device, weight type, and reference. */
const TOLERANCE: Record<Device, Record<Quant, { llamacpp: number; transformers: number }>> = {
  reference: {
    f32: { llamacpp: 1e-3, transformers: 1e-3 },
    // No activation quantization, so llama.cpp is about as far as transformers.
    q8_0: { llamacpp: 4e-2, transformers: 6e-2 },
  },
  'cpu-simd': {
    f32: { llamacpp: 1e-3, transformers: 1e-3 },
    q8_0: { llamacpp: 2e-2, transformers: 6e-2 },
  },
};

/**
 * Position 0's tolerance against llama.cpp where both engines quantize alike.
 * ggml's CPU GELU reads a binary16 table, rounding its input and output to
 * binary16 (2^-11 relative each), so Gemma's GeGLU gets a wider bound; the
 * engine computes it in f32, as transformers does.
 */
const FIRST_POSITION: Record<string, number> = { gemma: 5e-4 };
const FIRST_POSITION_DEFAULT = 1e-5;

function range(rows: readonly (readonly number[])[]): number {
  let lo = Infinity;
  let hi = -Infinity;
  for (const row of rows) {
    for (const v of row) {
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
  }
  return hi - lo;
}

function argmax(values: ArrayLike<number>): number {
  let best = 0;
  for (let i = 1; i < values.length; i++) if (values[i]! > values[best]!) best = i;
  return best;
}

function runnerUpMargin(values: readonly number[]): number {
  const best = argmax(values);
  let second = -Infinity;
  for (let i = 0; i < values.length; i++) if (i !== best) second = Math.max(second, values[i]!);
  return values[best]! - second;
}

interface Check {
  ok(value: unknown, message?: string): void;
}

/** Compare the engine's `[12, vocab]` logits with one reference. */
function compare(
  t: Check,
  label: string,
  logits: Float32Array,
  expected: readonly (readonly number[])[],
  tolerance: number,
  firstPosition: number | null,
): void {
  const span = range(expected);
  const atol = tolerance * span;
  let worst = 0;
  for (let p = 0; p < expected.length; p++) {
    const want = expected[p]!;
    const got = logits.subarray(p * VOCAB, (p + 1) * VOCAB);
    let error = 0;
    for (let i = 0; i < VOCAB; i++) error = Math.max(error, Math.abs(got[i]! - want[i]!));
    worst = Math.max(worst, error);
    if (p === 0 && firstPosition !== null) {
      t.ok(
        error / span <= firstPosition,
        `${label}: position 0 is ${(error / span).toExponential(2)} from the reference`,
      );
    }
    const mine = argmax(got);
    const theirs = argmax(want);
    if (runnerUpMargin(want as number[]) > 2 * atol) {
      t.ok(mine === theirs, `${label}: position ${p} picks ${mine}, the reference ${theirs}`);
    } else {
      t.ok(
        want[mine]! >= want[theirs]! - 2 * atol && got[theirs]! >= got[mine]! - 2 * atol,
        `${label}: position ${p}'s near tie between ${mine} and ${theirs} exceeds ${2 * atol}`,
      );
    }
  }
  t.ok(
    worst / span <= tolerance,
    `${label}: ${(worst / span).toExponential(2)} relative error exceeds ${tolerance}`,
  );
}

const DEVICES: Record<Device, DeviceBackend> = {
  reference: new ReferenceBackend(),
  'cpu-simd': new CpuSimdBackend(0, { maximumPages: 1024 }),
};

describe('internal:llm/llama — logit parity with llama.cpp and transformers', () => {
  it('uses the same token ids as both references', (t) => {
    t.deepEqual(transformers.ids, [1, 17, 42, 99, 5, 64, 127, 3, 88, 23, 51, 9]);
    for (const family of FAMILIES) {
      for (const quant of ['f32', 'q8_0'] as const) {
        t.equal(llamacpp[`${family}-${quant}`]!.length, transformers.ids.length);
      }
    }
  });

  for (const deviceName of ['reference', 'cpu-simd'] as const) {
    for (const family of FAMILIES) {
      for (const quant of ['f32', 'q8_0'] as const) {
        it(`${family} ${quant} on ${deviceName}`, async (t) => {
          const bytes = await readFixture(`${family}-${quant}.gguf`);
          using model = await LlamaModel.load(parseGguf(bytes), DEVICES[deviceName]);
          using cache = await model.createCache(transformers.ids.length);
          const logits = await model.forward(cache, transformers.ids, { allLogits: true });
          t.equal(logits.length, transformers.ids.length * VOCAB);
          const tolerance = TOLERANCE[deviceName][quant];
          const exactFirst = quant === 'f32' || deviceName === 'cpu-simd';
          compare(
            t,
            `${family}-${quant} vs llama.cpp`,
            logits,
            llamacpp[`${family}-${quant}`]!,
            tolerance.llamacpp,
            exactFirst ? (FIRST_POSITION[family] ?? FIRST_POSITION_DEFAULT) : null,
          );
          compare(
            t,
            `${family}-${quant} vs transformers`,
            logits,
            transformers.models[family]!.logits,
            tolerance.transformers,
            null,
          );
        });
      }
    }
  }

  // The tolerances above are wide enough to hide a row-dependent kernel
  // error, but cpu-simd computes each position's row the same way whether it
  // arrives in a batched prefill or alone through the KV cache. So decoding
  // one token at a time must reproduce the prefill's logits bit for bit.
  for (const family of FAMILIES) {
    for (const quant of ['f32', 'q8_0'] as const) {
      it(`${family} ${quant} on cpu-simd decodes exactly as it prefills`, async (t) => {
        const bytes = await readFixture(`${family}-${quant}.gguf`);
        using model = await LlamaModel.load(parseGguf(bytes), DEVICES['cpu-simd']);
        const ids = transformers.ids;
        let prefill: Float32Array;
        {
          using cache = await model.createCache(ids.length);
          prefill = await model.forward(cache, ids, { allLogits: true });
        }
        using cache = await model.createCache(ids.length);
        for (let p = 0; p < ids.length; p++) {
          const step = await model.forward(cache, [ids[p]!]);
          const want = prefill.subarray(p * VOCAB, (p + 1) * VOCAB);
          let differing = 0;
          for (let i = 0; i < VOCAB; i++) if (!Object.is(step[i], want[i])) differing++;
          t.equal(differing, 0, `${family}-${quant}: position ${p} differs from the prefill`);
        }
      });
    }
  }
});
