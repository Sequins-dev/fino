/**
 * The transformers reference logits for the tiny models (see
 * hf-models/README.md) and the comparison the parity tests apply to them.
 */
import { DiskFileSystem } from 'fino:file';

/** The directory holding one subdirectory per transformers model. */
export const HF_MODELS = new URL('./hf-models', import.meta.url).pathname;
/** The directory holding the GGUF conversions and the reference logits. */
export const GGUF_MODELS = new URL('./models', import.meta.url).pathname;
export const VOCAB = 128;

async function readText(path: string): Promise<string> {
  const file = await new DiskFileSystem().open(path, 'r');
  try {
    return new TextDecoder().decode(await file.bytes());
  } finally {
    await file.close();
  }
}

/** transformers' logits for `ids` at every position, by model. */
export const reference = JSON.parse(
  await readText(`${GGUF_MODELS}/transformers-reference.json`),
) as {
  ids: number[];
  models: Record<string, { logits: number[][] }>;
};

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

export interface Check {
  ok(value: unknown, message?: string): void;
}

/** The relative error of `[12, vocab]` logits against the reference, checking top-1 everywhere. */
export function compareLogits(
  t: Check,
  label: string,
  logits: Float32Array,
  expected: readonly (readonly number[])[],
  tolerance: number,
): number {
  const span = range(expected);
  let worst = 0;
  for (let p = 0; p < expected.length; p++) {
    const want = expected[p]!;
    const got = logits.subarray(p * VOCAB, (p + 1) * VOCAB);
    for (let i = 0; i < VOCAB; i++) worst = Math.max(worst, Math.abs(got[i]! - want[i]!));
    t.ok(
      argmax(got) === argmax(want),
      `${label}: position ${p} picks ${argmax(got)}, transformers ${argmax(want)}`,
    );
  }
  t.ok(
    worst / span <= tolerance,
    `${label}: ${(worst / span).toExponential(2)} relative error exceeds ${tolerance}`,
  );
  return worst / span;
}
