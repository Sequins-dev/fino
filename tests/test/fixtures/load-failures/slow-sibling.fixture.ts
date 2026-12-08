// A sibling whose test takes long enough that broken files claimed after it
// settle first, so a runner reporting in completion order would list it after
// them. Run by tests/test/load-failures.test.ts.
import { describe, it } from 'fino:test/test';

describe('slow sibling', () => {
  it('passes after its neighbours settle', async (t) => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    t.ok(true);
  });
});
