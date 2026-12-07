// A sibling that passes. Run by tests/test/load-failures.test.ts.
import { describe, it } from 'fino:test/test';

describe('sibling', () => {
  it('passes', (t) => t.ok(true));
});
