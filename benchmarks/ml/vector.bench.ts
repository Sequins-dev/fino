/**
 * Benchmarks for fino:ml/vector
 *
 * Run with: cargo run -- bench benchmarks/ml/vector.bench.ts
 */
import { VectorIndex } from 'fino:ml/vector';
import { bench } from 'fino:bench';

const dimensions = 384;
let seed = 1;
function next(): number {
  seed = (seed * 16807) % 2147483647;
  return seed / 2147483647 - 0.5;
}
function vector(): Float32Array {
  return Float32Array.from({ length: dimensions }, next);
}

const small = new VectorIndex({ dimensions });
const large = new VectorIndex({ dimensions });
for (let i = 0; i < 1_000; i++) await small.add(`v${i}`, vector());
for (let i = 0; i < 10_000; i++) await large.add(`v${i}`, vector());
const query = vector();

bench('ml/vector', (b) => {
  b.measure('search top-10 of 1k x 384 cosine', () => small.search(query));
  b.measure('search top-10 of 10k x 384 cosine', () => large.search(query));
  b.measure('add 384-wide vector', async () => {
    await small.add('hot', query);
  });
});
