/**
 * Benchmarks for fino:ratelimit
 *
 * Run with: cargo run -- bench benchmarks/ratelimit.bench.ts
 */
import { RateLimiter } from 'fino:ratelimit';
import { bench } from 'fino:bench';

const big = 1_000_000_000;
const bucket = new RateLimiter({ limit: big, windowMs: 1_000 });
const fixed = new RateLimiter({ limit: big, windowMs: 1_000, algorithm: 'fixed-window' });
const sliding = new RateLimiter({ limit: big, windowMs: 1_000, algorithm: 'sliding-window' });
const denied = new RateLimiter({ limit: 1, windowMs: 1e12, algorithm: 'fixed-window' });
await denied.take('k');

bench('ratelimit', (b) => {
  b.measure('token-bucket admit', async () => {
    await bucket.take('k');
  });
  b.measure('fixed-window admit', async () => {
    await fixed.take('k');
  });
  b.measure('sliding-window admit', async () => {
    await sliding.take('k');
  });
  b.measure('deny without subscribers', async () => {
    await denied.take('k');
  });
});
