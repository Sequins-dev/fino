/**
 * Numeric kernel cases, and the tests every case runs through.
 *
 * A case is a launch and the buffers it must leave behind. Each runs in the
 * interpreter against its expectation, so numerics are checked on every CI
 * run; on a Metal device when one is present; and every kernel the cases use
 * is validated as SPIR-V and compiled as MSL when those tools are installed.
 */
import { it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import type { KernelIR } from 'internal:kernel/ir';
import { lowerToMSL } from 'internal:kernel/msl';
import { lowerToSPIRV } from 'internal:kernel/spirv';
import type { Kernel } from 'internal:kernel/templates';
import { openDevice } from 'internal:metal';
import {
  EXACT,
  firstMismatch,
  interpret,
  onMetal,
  type Launch,
  type Tolerance,
  type Typed,
} from './harness.ts';
import { env, findValidator, os, run, withFile } from './tools.ts';

const fs = new DiskFileSystem();

/** A launch, and what each named buffer must hold afterwards. */
export interface Case {
  name: string;
  kernel: Kernel;
  launch: Launch;
  expect: Record<string, ArrayLike<number>>;
  /** For the interpreter; exact by default. */
  tolerance?: Tolerance;
  /** For a device, whose transcendental functions are not correctly rounded. */
  device?: Tolerance;
}

/** Each distinct kernel the cases use, once. */
export function distinctKernels(cases: readonly Case[]): KernelIR[] {
  const byKey = new Map<string, KernelIR>();
  for (const c of cases) byKey.set(c.kernel.key, c.kernel.ir);
  return [...byKey.values()];
}

function check(
  t: { ok(value: unknown, message?: string): void },
  c: Case,
  result: Record<string, Typed>,
  tolerance: Tolerance,
): void {
  for (const [name, want] of Object.entries(c.expect)) {
    const got = result[name]!;
    const at = firstMismatch(got, want, tolerance);
    t.ok(
      at < 0,
      at < 0
        ? `${c.name}: ${name}`
        : `${c.name}: ${name}[${at}] is ${got[at]}, want ${want[at]} (got ${Array.from(got)})`,
    );
  }
}

let metalCompiler = false;
if (os === 'darwin') {
  try {
    metalCompiler =
      (await run('/usr/bin/xcrun', ['-sdk', 'macosx', 'metal', '--version'])).code === 0;
  } catch {}
}
const validator = await findValidator();

/** Register the interpreter, device, and compiler tests for `cases`, inside a `describe`. */
export function runCases(cases: () => Case[]): void {
  it('computes every case in the interpreter', (t) => {
    for (const c of cases()) check(t, c, interpret(c.launch), c.tolerance ?? EXACT);
  });

  it('agrees with a Metal device on every case', async (t) => {
    using device = openDevice();
    if (!device) {
      t.ok(env.FINO_REQUIRE_METAL_DEVICE !== '1', 'Metal device is required');
      return;
    }
    for (const c of cases()) {
      check(t, c, await onMetal(device, c.launch), c.device ?? c.tolerance ?? EXACT);
    }
  });

  it(
    'lowers every kernel to valid SPIR-V',
    { skip: validator ? false : 'spirv-val is not installed' },
    async (t) => {
      for (const ir of distinctKernels(cases())) {
        // Half-precision kernels need a target with 16-bit storage; the rest
        // lower for the portable baseline, float atomics included.
        const words = lowerToSPIRV(ir, { names: true, caps: { f16: ir.caps.f16 ?? false } });
        await withFile('spv', new Uint8Array(words.buffer), async (path) => {
          const result = await run(validator!, ['--target-env', 'vulkan1.1', path]);
          t.equal(result.code, 0, result.output || `${ir.name} is valid SPIR-V`);
        });
      }
    },
  );

  it(
    'compiles every kernel with the Metal compiler',
    { skip: metalCompiler ? false : 'Metal compiler is not available' },
    async (t) => {
      const kernels = distinctKernels(cases());
      const compile = (ir: KernelIR) =>
        withFile('metal', new TextEncoder().encode(lowerToMSL(ir)), async (path) => {
          const output = `${path}.air`;
          try {
            const args = ['-sdk', 'macosx', 'metal', '-std=metal3.0', '-c', path, '-o', output];
            return { ir, result: await run('/usr/bin/xcrun', args) };
          } finally {
            try {
              await fs.unlink(output);
            } catch {}
          }
        });
      // A few compilers at a time, rather than one process per kernel at once.
      for (let start = 0; start < kernels.length; start += 8) {
        const results = await Promise.all(kernels.slice(start, start + 8).map(compile));
        for (const { ir, result } of results) {
          t.equal(result.code, 0, result.output || `${ir.name} compiles`);
        }
      }
    },
  );
}
