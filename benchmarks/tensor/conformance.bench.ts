/**
 * Benchmarks for fino:tensor/conformance
 *
 * Running groups of conformance cases against the reference CPU device,
 * which compares each case with itself as the oracle: the binary
 * elementwise cases, the reduction cases, and the whole suite. It times the runner and
 * the cases, which is what checking a backend costs before its own kernels.
 *
 * Run with: cargo run -- bench benchmarks/tensor/conformance.bench.ts
 */
import { bench } from 'fino:bench';
import { runConformance } from 'fino:tensor/conformance';

bench('tensor conformance', (b) => {
  for (const filter of ['binary', 'reduce']) {
    b.measure(`cpu cases matching '${filter}'`, async () => {
      await runConformance('cpu', { filter });
    });
  }
  b.measure('cpu whole suite', async () => {
    await runConformance('cpu');
  });
});
