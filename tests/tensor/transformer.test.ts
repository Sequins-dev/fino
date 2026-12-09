/**
 * The end-to-end check the tensor engine exists for: a miniature
 * decoder-only transformer, built from `fino:tensor/nn` layers and trained
 * with `fino:tensor/optim`'s AdamW and `clipGradNorm`, learns to reverse
 * sequences of digits (see `fixtures/transformer.ts`).
 *
 * On the reference CPU it trains to a loss far below chance and then
 * reverses held-out sequences exactly by greedy decoding, while the pool's
 * live buffers stay level across every step and return to their baseline.
 * The same seed repeats the same run, the decoder cannot see later tokens,
 * and a trained model saved with `fino:tensor/io` loads into a fresh one with
 * bit-identical outputs. On Metal, where a device opens, it trains to the
 * same standard. Vulkan runs in `tests/vulkan/transformer.test.ts`, which
 * the lavapipe CI job runs.
 *
 * Mixed precision trains the same model under `autocast` with a
 * `GradScaler`, over f32 master weights: on the CPU in both `f16` and
 * `bf16` to the CPU's exact bar, and on Metal in the half precision the
 * device holds.
 */
import { describe, it } from 'fino:test/test';
import { MemoryFileSystem } from 'fino:file/memory';
import { Generator, noGrad, tensor } from 'fino:tensor';
import { loadSafetensors, saveSafetensors } from 'fino:tensor/io';
import { gpuProvider } from 'internal:gpu/backend';
import { openMetalDriver } from 'internal:gpu/metal';
import { defaultRegistry } from 'internal:tensor/registry';
import {
  BATCH,
  CONTEXT,
  HELD_OUT,
  LENGTH,
  STEPS,
  TinyLanguageModel,
  VOCAB,
  batch,
  exact,
  greedy,
  unreturnedBuffers,
  loss,
  reversedRows,
  train,
  CPU_BAR,
  GPU_BAR,
  halfFor,
  trainsToConvergence,
} from './fixtures/transformer.ts';

const metal = openMetalDriver();
await metal?.dispose();
// Below the CPU's priority, so 'auto' is unaffected.
if (metal && !defaultRegistry.types().includes('gpumetal')) {
  defaultRegistry.register(gpuProvider('gpumetal', () => openMetalDriver(), -60));
}

describe('a miniature transformer on the CPU', () => {
  it(
    'trains to convergence, reverses held-out sequences, and survives a save and load',
    { timeout: 180_000 },
    async (t) => {
      const baseline = await unreturnedBuffers('cpu');
      const model = await trainsToConvergence(t, 'cpu');
      try {
        // Save the trained weights, load them into a model built from another seed.
        const fs = new MemoryFileSystem();
        await saveSafetensors('/reverse.safetensors', model.stateDict(), {
          fs,
          metadata: { task: 'reverse', steps: String(STEPS) },
        });
        using fresh = new TinyLanguageModel(new Generator(999), 'cpu');
        {
          using loaded = await loadSafetensors('/reverse.safetensors', { fs, device: 'cpu' });
          t.deepEqual(loaded.metadata, { task: 'reverse', steps: String(STEPS) });
          await fresh.loadStateDict(loaded.tensors);
        }
        using probe = batch(new Generator(5), 8, 'cpu');
        model.eval();
        fresh.eval();
        using want = noGrad(() => model.forward(probe.inputs));
        using got = noGrad(() => fresh.forward(probe.inputs));
        t.equal(
          [...(await got.bytes())].join(),
          [...(await want.bytes())].join(),
          'the loaded model computes bit-identical logits',
        );
      } finally {
        model.dispose();
      }
      t.equal(await unreturnedBuffers('cpu'), baseline, 'every buffer came back');
    },
  );

  it('repeats exactly from the same seed', async (t) => {
    const runs = [];
    for (let i = 0; i < 2; i++) {
      const run = await train('cpu', { steps: 3, seed: 11 });
      const state: string[] = [];
      for (const value of run.model.stateDict().values())
        state.push([...(await value.bytes())].join());
      run.model.dispose();
      runs.push({ losses: run.losses, norms: run.norms, state });
    }
    t.deepEqual(runs[1]!.losses, runs[0]!.losses, 'the same losses');
    t.deepEqual(runs[1]!.norms, runs[0]!.norms, 'the same gradient norms');
    t.deepEqual(runs[1]!.state, runs[0]!.state, 'the same weights');
    const other = await train('cpu', { steps: 1, seed: 12 });
    other.model.dispose();
    t.notEqual(other.losses[0], runs[0]!.losses[0], 'another seed differs');
  });

  it('cannot see later tokens', async (t) => {
    using model = new TinyLanguageModel(new Generator(4), 'cpu');
    model.eval();
    const ids = [1, 2, 3, 4, 6, 4, 3, 2];
    const changed = [...ids];
    changed[CONTEXT - 1] = 0;
    using a = noGrad(() => model.forward(tensor([ids])));
    using b = noGrad(() => model.forward(tensor([changed])));
    const left = Array.from(await a.data(), Number);
    const right = Array.from(await b.data(), Number);
    const earlier = (CONTEXT - 1) * VOCAB;
    t.deepEqual(
      right.slice(0, earlier),
      left.slice(0, earlier),
      'earlier positions are bit-identical',
    );
    t.notEqual(
      right.slice(earlier).join(),
      left.slice(earlier).join(),
      'the changed position differs',
    );
  });

  it('cannot reverse sequences before training', async (t) => {
    using model = new TinyLanguageModel(new Generator(3), 'cpu');
    const held = batch(new Generator(8), HELD_OUT, 'cpu');
    try {
      const got = await greedy(model, held.digits);
      t.ok(exact(got, await reversedRows(held.digits)) <= 2, 'so greedy success means learning');
      t.ok(got.every((row) => row.length === LENGTH));
    } finally {
      held.dispose();
    }
  });

  it('scores only the answer positions', async (t) => {
    using model = new TinyLanguageModel(new Generator(3), 'cpu');
    const examples = batch(new Generator(1), BATCH, 'cpu');
    try {
      t.deepEqual(examples.inputs.shape, [BATCH, CONTEXT]);
      t.deepEqual(examples.targets.shape, [BATCH, LENGTH]);
      const inputs = Array.from(await examples.inputs.data(), Number);
      const targets = Array.from(await examples.targets.data(), Number);
      // Row 0: digits, separator, then the reversed digits but the last.
      t.deepEqual(inputs.slice(LENGTH + 1, CONTEXT), targets.slice(0, LENGTH - 1));
      t.deepEqual(inputs.slice(0, LENGTH).reverse(), targets.slice(0, LENGTH));
      using value = loss(model, examples);
      t.deepEqual(value.shape, []);
    } finally {
      examples.dispose();
    }
  });
});

describe('a miniature transformer with mixed precision on the CPU', () => {
  for (const dtype of ['f16', 'bf16'] as const) {
    it(
      `trains to convergence under autocast('${dtype}') with loss scaling`,
      { timeout: 180_000 },
      async (t) => {
        const baseline = await unreturnedBuffers('cpu');
        const model = await trainsToConvergence(t, 'cpu', CPU_BAR, { autocast: dtype });
        t.ok(
          model.parameters().every((parameter) => parameter.dtype === 'f32'),
          'the master weights stay f32',
        );
        model.dispose();
        t.equal(await unreturnedBuffers('cpu'), baseline, 'every buffer came back');
      },
    );
  }
});

describe('a miniature transformer on Metal', () => {
  if (!metal) {
    it('needs a Metal device', (t) => t.ok(true, 'no Metal device here; skipped'));
    return;
  }
  it('trains to convergence and reverses held-out sequences', { timeout: 300_000 }, async (t) => {
    const baseline = await unreturnedBuffers('gpumetal');
    const model = await trainsToConvergence(t, 'gpumetal', GPU_BAR);
    model.dispose();
    t.equal(await unreturnedBuffers('gpumetal'), baseline, 'every buffer came back');
  });

  it('trains to convergence with mixed precision', { timeout: 300_000 }, async (t) => {
    const half = halfFor('gpumetal');
    if (half === null) return t.ok(true, 'this Metal device holds no half precision; skipped');
    const baseline = await unreturnedBuffers('gpumetal');
    const model = await trainsToConvergence(t, 'gpumetal', GPU_BAR, { autocast: half });
    model.dispose();
    t.equal(await unreturnedBuffers('gpumetal'), baseline, 'every buffer came back');
  });
});
