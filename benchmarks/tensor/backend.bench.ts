/**
 * Benchmarks for fino:tensor/backend
 *
 * The cost of the backend interface itself: the same small elementwise
 * chain and matrix product realized on the reference CPU device and on a
 * device registered through `registerProvider` that delegates every method
 * to a `ReferenceBackend`. The difference is what an out-of-tree backend
 * pays for being reached through the public interface.
 *
 * Run with: cargo run -- bench benchmarks/tensor/backend.bench.ts
 */
import { bench } from 'fino:bench';
import { Generator, realize, type Tensor } from 'fino:tensor';
import {
  ReferenceBackend,
  makeDevice,
  registerProvider,
  type DeviceBackend,
} from 'fino:tensor/backend';

/** A reference backend seen as another device type, every method forwarded. */
function delegating(type: string): DeviceBackend {
  const inner = new ReferenceBackend();
  const device = makeDevice(type, 0);
  return new Proxy(inner, {
    get: (target, key) => {
      if (key === 'device') return device;
      const value = Reflect.get(target, key) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const backend = delegating('benchdelegate');
registerProvider({
  type: 'benchdelegate',
  priority: -1,
  probe: () => Promise.resolve([backend]),
  probeSync: () => [backend],
});

async function operands(device: string): Promise<[Tensor, Tensor]> {
  const rng = new Generator(3);
  const a = rng.normal([64, 64], { device });
  const b = rng.normal([64, 64], { device });
  await realize(a, b);
  return [a, b];
}

const release = ([a, b]: [Tensor, Tensor]) => {
  a.dispose();
  b.dispose();
};

bench('tensor backend interface', (b) => {
  for (const device of ['cpu', 'benchdelegate']) {
    b.measure(`${device} elementwise chain 64x64`, {
      setup: () => operands(device),
      fn: async ([x, y]) => {
        using out = x.mul(y).add(1).relu();
        await realize(out);
      },
      teardown: release,
    });
    b.measure(`${device} matmul 64x64`, {
      setup: () => operands(device),
      fn: async ([x, y]) => {
        using out = x.matmul(y);
        await realize(out);
      },
      teardown: release,
    });
  }
});
