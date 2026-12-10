// A first file that holds ordered output for seconds, long enough that the
// runner would once have reported what it was waiting on. Run by
// tests/test/ordering.test.ts with --timeout 4000.
import { describe, it } from 'fino:test/test';

describe('hold outer', () => {
  it('hold slow', async (t) => {
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    t.ok(true);
  });
});
