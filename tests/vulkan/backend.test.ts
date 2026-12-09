/**
 * The GPU driver contract and the tensor backend on a real Vulkan device:
 * the shared driver suite, the tensor conformance suite with fusion, a
 * multiply and an add kept as two roundings, and every module the kernel
 * cache compiled along the way validated by `spirv-val`.
 *
 * Without a device the driver can use, the suites are absent and the
 * availability test says why; `FINO_REQUIRE_VULKAN=1` makes that a failure.
 * `FINO_REQUIRE_SPIRV=1` likewise requires the validator.
 */
import { describe, it } from 'fino:test/test';
import { GpuBackend, gpuProvider } from 'internal:gpu/backend';
import type { GpuDriver, GpuPipelineLayout, GpuProgram } from 'internal:gpu/driver';
import { openVulkanDriver, tryOpenVulkanDriver } from 'internal:gpu/vulkan';
import { formatReport, runConformance } from 'internal:tensor/conformance';
import { backendFor } from 'internal:tensor/create';
import { binary } from 'internal:tensor/dispatch';
import { defaultRegistry } from 'internal:tensor/registry';
import { fromValues, realize } from 'internal:tensor/tensor';
import { driverConformance, unexplainedSkips } from '../gpu/conformance.ts';
import { env, findValidator, run, withFile } from '../kernel/tools.ts';

const probe = tryOpenVulkanDriver();
await probe.driver?.dispose();
const validator = await findValidator();

/** Every SPIR-V program drivers opened here were asked to compile. */
const compiled = new Map<Uint32Array, string>();

/** A driver on the device that remembers what it compiles. */
function driver(): GpuDriver {
  const opened = openVulkanDriver()!;
  const compile = opened.compile.bind(opened);
  opened.compile = (program: GpuProgram, layout: GpuPipelineLayout) => {
    if (program.dialect === 'spirv') compiled.set(program.words, program.entry);
    return compile(program, layout);
  };
  return opened;
}

describe('vulkan driver', () => {
  it('exists where a device can run its kernels', (t) => {
    if (probe.driver) {
      t.equal(probe.driver.info.dialect, 'spirv');
      t.match(probe.driver.info.name, /^vulkan: ./);
      t.ok(probe.driver.info.limits.bindingAlignment >= 16);
      return;
    }
    t.ok(
      env.FINO_REQUIRE_VULKAN !== '1',
      `FINO_REQUIRE_VULKAN=1 requires a usable Vulkan device: ${probe.reason}`,
    );
  });
});

if (probe.driver) {
  driverConformance('vulkan', driver);

  // Below the CPU's priority, so 'auto' is unaffected.
  defaultRegistry.register(gpuProvider('gpuvulkan', driver, -70));

  describe('vulkan tensor backend', () => {
    it('passes the tensor suite', async (t) => {
      const report = await runConformance('gpuvulkan');
      t.equal(report.failed, 0, formatReport(report));
      t.deepEqual(
        unexplainedSkips(report, backendFor('gpuvulkan')),
        [],
        'skips only what it lacks',
      );
    });

    it('keeps a multiply and an add as two roundings', async (t) => {
      const gpu = new GpuBackend(driver());
      // a * a rounds away its last bit; a fused multiply-add would keep it.
      // Only a driver that contracts can fail this: lavapipe, CI's device,
      // never does, so tests/kernel/spirv.test.ts checks the decorations.
      const a = 1 + 2 ** -12;
      const x = fromValues(gpu, [a, a, 2, 3], [4], 'f32');
      await realize(x);
      const fused = binary('add', binary('mul', x, x), -1);
      t.deepEqual(
        [...(await fused.data())],
        [Math.fround(Math.fround(a * a) - 1), Math.fround(Math.fround(a * a) - 1), 3, 8],
      );
      gpu.dispose();
    });

    it(
      'compiled only modules spirv-val accepts',
      { skip: validator ? false : 'no spirv-val' },
      async (t) => {
        t.ok(compiled.size > 20, `the suites compiled ${compiled.size} modules`);
        for (const [words, entry] of compiled) {
          const bytes = new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
          const result = await withFile('spv', bytes, (path) =>
            run(validator!, ['--target-env', 'vulkan1.1', path]),
          );
          t.equal(result.code, 0, `${entry}: ${result.output}`);
        }
      },
    );
  });
}

describe('vulkan validator', () => {
  it('is installed when required', (t) => {
    t.ok(validator !== null || env.FINO_REQUIRE_SPIRV !== '1', 'install spirv-val when required');
  });
});
