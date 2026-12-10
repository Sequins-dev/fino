/**
 * The miniature transformer of `tests/tensor/transformer.test.ts`, trained on
 * a real Vulkan device: it starts from the loss the reference CPU computes
 * for the same weights and batch, trains to convergence, reverses held-out
 * sequences exactly, keeps the pool's live buffers level across every step,
 * and its trained weights saved with `fino:tensor/io` load onto the CPU and
 * compute the logits the device does.
 *
 * Lavapipe, Mesa's CPU Vulkan driver, has a SPIR-V compiler independent of
 * MoltenVK's, so the CI job that runs this directory checks that training
 * works on a second Vulkan implementation, as `design/tensor-engine.md`
 * requires. Without a usable device the suite is absent and the availability
 * test says why; `FINO_REQUIRE_VULKAN=1` makes that a failure.
 *
 * It also trains with mixed precision (`autocast` and a `GradScaler` over
 * f32 master weights) in the half precision the device holds.
 */
import { describe, it } from 'fino:test/test';
import { Generator, noGrad } from 'fino:tensor';
import { decodeSafetensors, encodeSafetensors } from 'fino:tensor/io';
import { gpuProvider } from 'internal:gpu/backend';
import { openVulkanDriver, tryOpenVulkanDriver } from 'internal:gpu/vulkan';
import { defaultRegistry } from 'internal:tensor/registry';
import {
  BATCH,
  TinyLanguageModel,
  batch,
  unreturnedBuffers,
  loss,
  GPU_BAR,
  halfFor,
  trainsToConvergence,
} from '../tensor/fixtures/transformer.ts';
import { env } from '../kernel/tools.ts';

const probe = tryOpenVulkanDriver();
await probe.driver?.dispose();

describe('a miniature transformer on Vulkan', () => {
  it('has a device to train on', (t) => {
    if (probe.driver) return;
    t.ok(
      env.FINO_REQUIRE_VULKAN !== '1',
      `FINO_REQUIRE_VULKAN=1 requires a usable Vulkan device: ${probe.reason}`,
    );
  });

  if (!probe.driver) return;
  // Below the CPU's priority, so 'auto' is unaffected.
  if (!defaultRegistry.types().includes('gpuvulkan')) {
    defaultRegistry.register(gpuProvider('gpuvulkan', () => openVulkanDriver(), -70));
  }

  it('starts from the loss the CPU computes for the same weights and batch', async (t) => {
    const losses: number[] = [];
    for (const device of ['cpu', 'gpuvulkan']) {
      using model = new TinyLanguageModel(new Generator(21), device);
      using examples = batch(new Generator(22), BATCH, device);
      using value = noGrad(() => loss(model, examples));
      losses.push(await value.item());
    }
    const [cpu, vulkan] = losses as [number, number];
    t.ok(Math.abs(vulkan - cpu) <= 1e-4 * Math.abs(cpu), `${vulkan} against the CPU's ${cpu}`);
  });

  it(
    'trains to convergence, and its weights compute the same logits on the CPU',
    { timeout: 240_000 },
    async (t) => {
      const baseline = await unreturnedBuffers('gpuvulkan');
      const model = await trainsToConvergence(t, 'gpuvulkan', GPU_BAR);
      try {
        using onCpu = new TinyLanguageModel(new Generator(999), 'cpu');
        {
          using loaded = decodeSafetensors(await encodeSafetensors(model.stateDict()), {
            device: 'cpu',
          });
          await onCpu.loadStateDict(loaded.tensors);
        }
        model.eval();
        onCpu.eval();
        using cpuBatch = batch(new Generator(5), 8, 'cpu');
        using gpuBatch = batch(new Generator(5), 8, 'gpuvulkan');
        using want = noGrad(() => onCpu.forward(cpuBatch.inputs));
        using got = noGrad(() => model.forward(gpuBatch.inputs));
        const expected = Array.from(await want.data(), Number);
        const actual = Array.from(await got.data(), Number);
        let worst = 0;
        for (let i = 0; i < expected.length; i++) {
          worst = Math.max(
            worst,
            Math.abs(actual[i]! - expected[i]!) / (1 + Math.abs(expected[i]!)),
          );
        }
        t.ok(worst < 1e-3, `the logits agree within ${worst.toExponential(2)}`);
      } finally {
        model.dispose();
      }
      t.equal(await unreturnedBuffers('gpuvulkan'), baseline, 'every buffer came back');
    },
  );

  it('trains to convergence with mixed precision', { timeout: 240_000 }, async (t) => {
    const half = halfFor('gpuvulkan');
    if (half === null) return t.ok(true, 'this Vulkan device holds no half precision; skipped');
    const baseline = await unreturnedBuffers('gpuvulkan');
    const model = await trainsToConvergence(t, 'gpuvulkan', GPU_BAR, { autocast: half });
    model.dispose();
    t.equal(await unreturnedBuffers('gpuvulkan'), baseline, 'every buffer came back');
  });
});
