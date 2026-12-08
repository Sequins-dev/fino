/**
 * Benchmarks for fino:retry
 *
 * Run with: cargo run -- bench benchmarks/retry.bench.ts
 */
import { backoffDelayMs, isRetryable, NonRetryableError, parseRetryAfter, retry } from 'fino:retry';
import { bench } from 'fino:bench';

const marked = new NonRetryableError('stop');
const plain = new Error('again');
const immediate = (callback: () => void) => {
  queueMicrotask(callback);
  return () => {};
};

bench('retry', (b) => {
  b.measure('backoffDelayMs full jitter', () => backoffDelayMs(5, { baseDelayMs: 100 }));
  b.measure('parseRetryAfter seconds', () => parseRetryAfter('120'));
  b.measure('parseRetryAfter HTTP-date', () => parseRetryAfter('Wed, 21 Oct 2015 07:28:00 GMT', 0));
  b.measure('isRetryable', () => isRetryable(plain) && !isRetryable(marked));
  b.measure('retry first-attempt success', async () => {
    await retry(() => 1);
  });
  b.measure('retry two failures then success', async () => {
    let n = 0;
    await retry(
      () => {
        if (++n < 3) throw plain;
        return n;
      },
      { schedule: immediate },
    );
  });
});
