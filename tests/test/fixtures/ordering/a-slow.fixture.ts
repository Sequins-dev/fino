// First file: its groups finish last, so a completion-order runner would
// report them after b-fast. Run by tests/test/ordering.test.ts.
import { describe, it } from 'fino:test/test';

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('a slow outer', () => {
  it('a slow first', async (t) => {
    await delay(600);
    t.ok(true);
  });
  describe('a nested', () => {
    it('a nested one', (t) => t.ok(true));
    it('a nested two', (t) => t.ok(true));
  });
});

describe('a second group', () => {
  it('a second only', (t) => t.ok(true));
});
