/**
 * Benchmarks for fino:tensor
 *
 * Square `f32` matrix products on the reference CPU device and, where the
 * platform has a BLAS library, on the `blas` device. Each measurement
 * composes, realizes, and disposes one product of operands already realized,
 * so it times the product rather than generating its inputs. The same
 * product under `autocast('f16')` adds the casts mixed precision composes;
 * on the reference device half precision is a storage format, so this
 * measures their overhead, not a speedup.
 *
 * Run with: cargo run -- bench benchmarks/tensor.bench.ts
 */
import { bench } from 'fino:bench';
import { Generator, autocast, devices, matmul, realize, type Tensor } from 'fino:tensor';

const hasBlas = (await devices()).some((d) => d.type === 'blas');

/** Two realized `size` by `size` operands on `device`. */
async function operands(device: string, size: number): Promise<[Tensor, Tensor]> {
  const rng = new Generator(size);
  const a = rng.normal([size, size], { device });
  const b = rng.normal([size, size], { device });
  await realize(a, b);
  return [a, b];
}

async function product([a, b]: [Tensor, Tensor]): Promise<void> {
  using c = matmul(a, b);
  await realize(c);
}

const sizes: [string, number][] = [
  ['cpu', 32],
  ['cpu', 128],
  ...(hasBlas
    ? ([
        ['blas', 128],
        ['blas', 512],
        ['blas', 1024],
      ] as [string, number][])
    : []),
];

bench('tensor matmul', (b) => {
  for (const [device, size] of sizes) {
    b.measure(`${device} f32 ${size}x${size}`, {
      setup: () => operands(device, size),
      fn: product,
      teardown: ([x, y]) => {
        x.dispose();
        y.dispose();
      },
    });
  }
});

bench('tensor matmul under autocast', (b) => {
  for (const size of [32, 128]) {
    b.measure(`cpu f32 operands, autocast f16, ${size}x${size}`, {
      setup: () => operands('cpu', size),
      fn: async ([a, b]) => {
        using c = autocast('f16', () => matmul(a, b));
        await realize(c);
      },
      teardown: ([x, y]) => {
        x.dispose();
        y.dispose();
      },
    });
  }
});
